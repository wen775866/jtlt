using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

namespace JtltFlasher;

/// <summary>
/// 双系统分区向导：只读检测 + 分步中文引导。
/// 不自动分区、不自动改任何设置；压缩卷由用户在磁盘管理里手动完成。
/// </summary>
internal sealed class PartitionWizardPanel : UserControl
{
    /// <summary>安全检查清单是否全部确认；未全部确认时禁止写入启动盘。</summary>
    public static bool AllConfirmed { get; private set; }

    /// <summary>自动检测到的硬拦截项（快速启动未关/磁盘异常/固件组合不正常）。
    /// 检测明确报红时，光勾选清单也不能写入，必须处理后重新检测。</summary>
    public static string DetectionBlockers { get; private set; } = "";

    private readonly Label _detectLabel = new() { AutoSize = true, MaximumSize = new Size(570, 0), Margin = new Padding(3, 6, 3, 6) };
    private readonly List<CheckBox> _checks = new();
    private readonly Label _checkStatus = new() { AutoSize = true, MaximumSize = new Size(570, 0), Margin = new Padding(3, 6, 3, 6), ForeColor = Color.DarkRed };
    private readonly RichTextBox _guide = new()
    {
        Width = 570,
        Height = 300,
        ReadOnly = true,
        BorderStyle = BorderStyle.FixedSingle,
        Font = new Font("Microsoft YaHei UI", 10F),
    };
    private readonly Button _refreshBtn = new() { Text = "重新检测", Width = 110, Height = 34 };
    private readonly Button _diskMgmtBtn = new() { Text = "打开磁盘管理", Width = 140, Height = 34 };
    private readonly Button _powerOptBtn = new() { Text = "打开电源选项", Width = 140, Height = 34 };

    public PartitionWizardPanel()
    {
        Dock = DockStyle.Fill;
        Font = new Font("Microsoft YaHei UI", 10F);

        var layout = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            Padding = new Padding(14),
            WrapContents = false,
            AutoScroll = true,
        };
        Controls.Add(layout);

        layout.Controls.Add(new Label
        {
            Text = "装双系统前，先在这里检测并按步骤压缩出 Linux 分区（本向导只检测、不自动分区）",
            AutoSize = true,
            Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold),
        });
        layout.Controls.Add(_detectLabel);

        var btnRow = new FlowLayoutPanel { AutoSize = true };
        _refreshBtn.Click += async (_, _) => await DetectAsync();
        _diskMgmtBtn.Click += (_, _) => OpenDiskManagement();
        _powerOptBtn.Click += (_, _) => OpenPowerOptions();
        btnRow.Controls.Add(_refreshBtn);
        btnRow.Controls.Add(_diskMgmtBtn);
        btnRow.Controls.Add(_powerOptBtn);
        layout.Controls.Add(btnRow);

        layout.Controls.Add(new Label
        {
            Text = "安全检查清单（全部勾选后才能写入启动盘；检测不到的项目必须手动核对后勾选）",
            AutoSize = true,
            Font = new Font("Microsoft YaHei UI", 10F, FontStyle.Bold),
            ForeColor = Color.DarkRed,
        });
        string[] checkItems =
        {
            "重要文件已备份到移动硬盘/网盘（分区和装系统都有丢数据风险）",
            "BitLocker 恢复密钥已保存并验证能查到（没开 BitLocker 也要确认过）",
            "快速启动已关闭（见上方检测；检测不到就手动去电源选项确认）",
            "小主机已接通电源，操作期间不会断电/没电关机",
            "磁盘健康无警告：磁盘管理里磁盘状态正常，没有「动态」磁盘/RAID/存储空间",
            "已确认是 UEFI+GPT 或 Legacy+MBR 正常组合；老机器若是 32 位 UEFI 已知不能装 64 位 Debian",
            "明白红线：不删 EFI/恢复分区、不选整盘安装、不格式化 Windows 的 NTFS 分区和未分配空间",
            "装系统前会正常关机（关机，不是睡眠/休眠），且知道无法进系统时先停手看恢复手册",
        };
        foreach (var item in checkItems)
        {
            var cb = new CheckBox { Text = item, Width = 560, AutoSize = true, MaximumSize = new Size(560, 0) };
            cb.CheckedChanged += (_, _) => UpdateCheckStatus();
            _checks.Add(cb);
            layout.Controls.Add(cb);
        }
        layout.Controls.Add(_checkStatus);
        UpdateCheckStatus();

        _guide.Text = GuideText;
        layout.Controls.Add(_guide);

        _ = DetectAsync();
    }

    private void UpdateCheckStatus()
    {
        var done = _checks.Count(c => c.Checked);
        AllConfirmed = done == _checks.Count && DetectionBlockers.Length == 0;
        _checkStatus.Text = DetectionBlockers.Length > 0
            ? "⛔ 自动检测有红项未处理，禁止写入：" + DetectionBlockers + "（处理后点「重新检测」）"
            : AllConfirmed
                ? "✅ 检查清单全部确认，可以去「② 制作启动盘」写入。"
                : $"⛔ 检查清单 {done}/{_checks.Count}，未全部确认前禁止写入启动盘。";
        _checkStatus.ForeColor = AllConfirmed ? Color.DarkGreen : Color.DarkRed;
    }

    private async Task DetectAsync()
    {
        _refreshBtn.Enabled = false;
        _detectLabel.Text = "正在检测磁盘、BitLocker 和快速启动状态…";
        try
        {
            var (report, blockers) = await Task.Run(Detect);
            DetectionBlockers = blockers;
            _detectLabel.Text = report;
            UpdateCheckStatus();
        }
        catch (Exception ex)
        {
            _detectLabel.Text = "检测失败：" + ex.Message + "\n请按下面步骤手动检查。";
        }
        finally
        {
            _refreshBtn.Enabled = true;
        }
    }

    private static (string Report, string Blockers) Detect()
    {
        var lines = new List<string>();
        var blockers = new List<string>();

        // C 盘容量与剩余（DriveInfo，只读）
        double freeGb = -1;
        try
        {
            var sysRoot = Path.GetPathRoot(Environment.SystemDirectory) ?? "C:\\";
            var c = new DriveInfo(sysRoot);
            var totalGb = c.TotalSize / 1024.0 / 1024 / 1024;
            freeGb = c.AvailableFreeSpace / 1024.0 / 1024 / 1024;
            lines.Add($"C 盘：总 {totalGb:F0} GB，剩余 {freeGb:F0} GB");
        }
        catch
        {
            lines.Add("C 盘：读取失败，请在资源管理器里手动看剩余空间");
        }

        // 系统盘总容量与未分配空间（PowerShell Storage，只读查询）
        var (diskGb, unallocGb, style) = QuerySystemDisk();
        if (diskGb > 0)
        {
            lines.Add($"系统盘：总 {diskGb:F0} GB，分区表 {style}，当前未分配空间约 {unallocGb:F1} GB（所有空隙总和估算，以磁盘管理里黑色区域为准）");
            if (unallocGb >= 28)
                lines.Add("✅ 未分配空间已够装 Linux（≥30GB 左右），不用再压缩，直接做启动盘。");
        }
        else
        {
            lines.Add("系统盘未分配空间：自动检测失败，打开磁盘管理看有没有黑色「未分配」区域。");
        }

        // 建议大小分档（已压够空间就不再给压缩建议，免得自相矛盾）
        if (unallocGb < 28)
            lines.Add(Recommend(freeGb));

        // BitLocker
        lines.Add("BitLocker：" + QueryBitLocker());

        // 快速启动（注册表只读）
        var fastStartup = QueryFastStartup();
        lines.Add("快速启动：" + fastStartup);
        if (fastStartup.StartsWith("已开启"))
            blockers.Add("快速启动还没关");

        // 固件类型 + Secure Boot（只读）
        var firmware = QueryFirmware(style);
        lines.Add("固件：" + firmware);
        if (firmware.Contains("组合不正常") || firmware.Contains("无法从这块盘启动"))
            blockers.Add("固件与分区表组合不正常");

        // 磁盘健康（PowerShell Get-PhysicalDisk，只读）
        var health = QueryDiskHealth();
        lines.Add("磁盘健康：" + health);
        if (health.StartsWith("⚠"))
            blockers.Add("磁盘健康异常");

        return (string.Join("\n", lines), string.Join("、", blockers));
    }

    private static string Recommend(double freeGb)
    {
        if (freeGb < 0) return "建议：C 盘剩余至少留 40GB 再考虑双系统，Linux 分区建议 30GB 起。";
        if (freeGb < 40)
            return "⚠ 建议：C 盘剩余不足 40GB，不建议现在装双系统。先清理/卸载大软件，或换大硬盘；硬压缩会让 Windows 没空间更新。";
        if (freeGb < 80)
            return "建议：给 Linux 压缩 30GB（压缩量填 30720 MB）。后端本身很小，30GB 够系统+聊天/提醒数据用很久。";
        return "建议：给 Linux 压缩 40–60GB（40GB 填 40960 MB，60GB 填 61440 MB）。空间大可多给，方便以后放相册/文件服务，数据会慢慢增长。";
    }

    private static (double DiskGb, double UnallocGb, string Style) QuerySystemDisk()
    {
        try
        {
            const string script =
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
                "$d = Get-Disk | Where-Object { $_.IsBoot -eq $true } | Select-Object -First 1; " +
                "if ($d) { $used = (Get-Partition -DiskNumber $d.Number | Measure-Object -Property Size -Sum).Sum; " +
                "Write-Output ('DISKGB=' + [math]::Round($d.Size / 1GB, 1)); " +
                "Write-Output ('UNALLOCGB=' + [math]::Round(($d.Size - $used) / 1GB, 1)); " +
                "Write-Output ('STYLE=' + $d.PartitionStyle) }";
            var output = RunCapture("powershell.exe",
                $"-NoProfile -ExecutionPolicy Bypass -Command \"{script}\"", 20000, Encoding.UTF8);
            double disk = -1, unalloc = -1;
            var style = "未知";
            foreach (var line in output.Split('\n'))
            {
                var t = line.Trim();
                if (t.StartsWith("DISKGB="))
                    double.TryParse(t[7..], NumberStyles.Float, CultureInfo.InvariantCulture, out disk);
                else if (t.StartsWith("UNALLOCGB="))
                    double.TryParse(t[10..], NumberStyles.Float, CultureInfo.InvariantCulture, out unalloc);
                else if (t.StartsWith("STYLE="))
                    style = t[6..];
            }
            return (disk, Math.Max(unalloc, 0), style);
        }
        catch
        {
            return (-1, -1, "未知");
        }
    }

    private static string QueryBitLocker()
    {
        try
        {
            var sysDrive = (Path.GetPathRoot(Environment.SystemDirectory) ?? "C:\\").TrimEnd('\\');
            if (sysDrive.Length != 2 || !char.IsAsciiLetter(sysDrive[0]) || sysDrive[1] != ':')
                sysDrive = "C:";
            var output = RunCapture("manage-bde.exe", $"-status {sysDrive}", 20000);
            var lower = output.ToLowerInvariant();
            // 暂停保护时 Protection Off 但加密百分比仍是 100%，盘还是加密的，
            // 不能报"已解密"；只要加密百分比 >0 就按已开启处理。
            var pctMatch = System.Text.RegularExpressions.Regex.Match(
                output, @"(?:Percentage Encrypted|已加密百分比)[:：]\s*([0-9.]+)\s*%");
            if (pctMatch.Success &&
                double.TryParse(pctMatch.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out var pct) &&
                pct > 0)
                return $"磁盘已加密 {pct:F0}%（含暂停保护状态）。装双系统前务必保存恢复密钥（设置→隐私和安全性→设备加密，或微软账号网页查），否则可能进不了 Windows。";
            if (lower.Contains("protection on") || lower.Contains("fully encrypted") ||
                output.Contains("保护已打开") || output.Contains("保护状态:    已打开") || output.Contains("完全加密"))
                return "已开启。装双系统前务必保存恢复密钥（设置→隐私和安全性→设备加密，或微软账号网页查），否则可能进不了 Windows。";
            if (lower.Contains("protection off") || output.Contains("保护已关闭") || output.Contains("已解密"))
                return "未开启/已解密，可以正常分区。";
            if (lower.Contains("percentage encrypted") || output.Contains("已加密百分比"))
                return "状态不明确，请手动查：设置→隐私和安全性→设备加密，并保存恢复密钥。";
            return "检测不到，请手动查：设置→隐私和安全性→设备加密；开着就先保存恢复密钥。";
        }
        catch
        {
            return "检测失败，请手动查：设置→隐私和安全性→设备加密；开着就先保存恢复密钥。";
        }
    }

    private static string QueryFastStartup()
    {
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(
                @"SYSTEM\CurrentControlSet\Control\Session Manager\Power");
            var value = key?.GetValue("HiberbootEnabled");
            if (value is int i)
                return i == 1
                    ? "已开启，需关闭：控制面板→电源选项→选择电源按钮的功能→更改当前不可用的设置→取消「启用快速启动」。不关的话 Linux 可能读不到 Windows 分区、双系统时钟也会乱。（若电源选项里根本没有「启用快速启动」勾选项，说明休眠已关、快速启动已自动失效，可视为已关闭。）"
                    : "已关闭 ✅";
            return "读不到状态，请手动确认：控制面板→电源选项→选择电源按钮的功能→取消「启用快速启动」。";
        }
        catch
        {
            return "读不到状态，请手动确认：控制面板→电源选项→选择电源按钮的功能→取消「启用快速启动」。";
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFirmwareType(out int firmwareType);

    private static string QueryFirmware(string partitionStyle)
    {
        var type = "未知";
        try
        {
            if (GetFirmwareType(out var ft))
                type = ft switch { 1 => "Legacy BIOS", 2 => "UEFI", _ => "未知" };
        }
        catch { /* 忽略，走手动确认 */ }

        var secureBoot = "未知";
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(
                @"SYSTEM\CurrentControlSet\Control\SecureBoot\State");
            if (key?.GetValue("UEFISecureBootEnabled") is int sb)
                secureBoot = sb == 1 ? "已开启（保持开启，用官方 Debian ISO，支持签名）" : "已关闭";
        }
        catch { /* 忽略 */ }

        var warn = "";
        if (type == "UEFI" && partitionStyle.Equals("MBR", StringComparison.OrdinalIgnoreCase))
            warn = " ⚠ UEFI+MBR 组合不正常，停下来先咨询，不要继续。";
        if (type == "Legacy BIOS" && partitionStyle.Equals("GPT", StringComparison.OrdinalIgnoreCase))
            warn = " ⚠ Legacy+GPT 无法从这块盘启动双系统，停下来先咨询，不要继续。";
        if (!Environment.Is64BitOperatingSystem)
            warn += " ⚠ 这是 32 位系统/老小主机，可能为 32 位 UEFI，装不了 64 位 Debian，先确认再动手。";
        return $"{type}，Secure Boot {secureBoot}。{warn}";
    }

    private static string QueryDiskHealth()
    {
        try
        {
            var output = RunCapture("powershell.exe",
                "-NoProfile -ExecutionPolicy Bypass -Command \"" +
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
                "Get-PhysicalDisk | ForEach-Object { Write-Output ($_.FriendlyName + '|' + $_.HealthStatus + '|' + $_.OperationalStatus) }\"",
                20000, Encoding.UTF8);
            var rows = output.Split('\n').Select(l => l.Trim())
                .Where(l => l.Contains("|")).ToList();
            if (rows.Count == 0)
                return "检测不到（命令无输出），请在磁盘管理里确认磁盘状态为「联机/正常」，有警告就停。";
            var bad = rows.Where(l => !l.Contains("|Healthy|")).ToList();
            return bad.Count == 0
                ? "Healthy ✅（仍建议装前备份，SMART 正常不等于不会坏）"
                : "⚠ 有磁盘状态异常：" + string.Join("；", bad) + "。先备份数据、停下来咨询，不要分区。";
        }
        catch
        {
            return "检测不到，请在磁盘管理里确认磁盘状态为「联机/正常」，有警告就停。";
        }
    }

    private static string RunCapture(string fileName, string arguments, int timeoutMs, Encoding? stdoutEncoding = null)
    {
        var psi = new ProcessStartInfo(fileName, arguments)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        if (stdoutEncoding != null) psi.StandardOutputEncoding = stdoutEncoding;
        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("启动检测命令失败");
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        if (!proc.WaitForExit(timeoutMs))
        {
            try { proc.Kill(entireProcessTree: true); } catch { /* 忽略 */ }
            throw new TimeoutException("检测命令超时");
        }
        Task.WaitAll(new Task[] { stdoutTask, stderrTask }, 2000);
        return stdoutTask.IsCompletedSuccessfully ? stdoutTask.Result : "";
    }

    private static void OpenDiskManagement()
    {
        try
        {
            Process.Start(new ProcessStartInfo("diskmgmt.msc") { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show("打不开磁盘管理：" + ex.Message + "\n手动打开：右键开始菜单→磁盘管理。",
                "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static void OpenPowerOptions()
    {
        try
        {
            Process.Start(new ProcessStartInfo("control.exe", "powercfg.cpl,,3") { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show("打不开电源选项：" + ex.Message + "\n手动打开：控制面板→电源选项→选择电源按钮的功能。",
                "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private const string GuideText =
        "【创建 Linux 分区：压缩卷步骤】\n" +
        "1. 先备份重要文件；BitLocker 开着先保存恢复密钥；关闭快速启动（见上方检测）。\n" +
        "2. 点上面「打开磁盘管理」（或右键开始菜单→磁盘管理）。\n" +
        "3. 在下半部分找到 C 盘所在的磁盘，右键点 C 盘分区→「压缩卷」。\n" +
        "4. 弹出窗口里在「输入压缩空间量(MB)」填数字（换算：30GB=30720，40GB=40960，50GB=51200，60GB=61440），点「压缩」。\n" +
        "5. 压缩完 C 盘右边会出现一块黑色条，写着「未分配」。这就是给 Linux 的空间。\n" +
        "   ⚠ 到此为止，不要右键它新建卷、不要格式化、不要给它分配盘符。\n" +
        "6. 回到本工具「重新检测」，未分配空间够了就去「制作启动盘」页签写 U 盘。\n" +
        "7. 装 Debian 时分区选「向导 - 使用最大的连续空闲空间」，它只用这块未分配空间，自动建好根分区（和交换分区）。\n" +
        "\n【红线：千万别动】\n" +
        "· 不要删/格式化 EFI 系统分区（几百 MB）和恢复分区，删了 Windows 可能起不来。\n" +
        "· 装 Debian 时不要选「使用整个磁盘」，那会清空 Windows。\n" +
        "· 不要把未分配空间在 Windows 里格式化成 NTFS。\n" +
        "\n【常见问题】\n" +
        "· 压缩量很小（明明剩余很多却只能压几 GB）：不可移动文件挡住了。依次试：关休眠（管理员终端 powercfg /h off）、关系统保护、把页面文件临时设小、磁盘碎片整理后重启再压。还不行就别硬来，考虑清理或换大硬盘。\n" +
        "· C 盘右边紧挨着恢复分区：压缩出的未分配空间在恢复分区右边，Debian 照样能用，不用挪动恢复分区。\n" +
        "· 动态磁盘/RAID：磁盘管理里显示「动态」或做了 RAID 的，不要装双系统，先咨询再动手。\n" +
        "· NVMe 硬盘：Debian 安装时看不到硬盘，多半是 BIOS 里硬盘模式为 RAID/RST，需改 AHCI——改之前先查自己机型教程，改错 Windows 会蓝屏，要先让 Windows 装好 AHCI 驱动。\n" +
        "· 交换分区（swap）：用向导自动分区会自己建，不用手动管；内存小的机器它能防后端被杀。\n" +
        "· 装完开机：出现 GRUB 菜单，选 Debian 进 Linux、选 Windows Boot Manager 进 Windows；默认进哪个可在 Debian 里改 GRUB 配置。\n" +
        "· Windows 大更新后双系统菜单没了：多半是引导顺序被改。进 BIOS 把 debian 设为第一启动项；还不行用启动 U 盘进救援模式重装 GRUB。\n" +
        "· 两个系统时间差 8 小时：快速启动没关干净，或在 Debian 里执行 timedatectl set-local-rtc 1。\n" +
        "\n【安装时防进不了系统】\n" +
        "· 分区只选「向导 - 使用最大的连续空闲空间」；看到 NTFS 分区就是 Windows，绝不格式化。\n" +
        "· EFI 系统分区复用现有的、不要格式化；GRUB 装到整块硬盘的 EFI，不要装到某个分区。\n" +
        "· 网卡驱动缺失预案：优先插有线网线装；WiFi 认不出就用带 non-free firmware 的 Debian ISO，装完再补驱动。\n" +
        "· 装完先确认 GRUB 菜单里 Debian 和 Windows 都在、都能进，再设默认启动项。\n" +
        "· Windows 大更新后复查：快速启动可能被重新开启、引导顺序可能被改，按下面恢复。\n" +
        "· Linux 更新内核保留至少一个旧内核，新内核起不来可在 GRUB 高级选项选旧的。\n" +
        "\n【无法进入系统兜底恢复（先停手，不要乱点重装）】\n" +
        "1. 黑屏/直接进 Windows 没菜单：进 BIOS 启动顺序，把 debian 设第一；或开机按启动菜单键手动选 debian。\n" +
        "2. GRUB rescue> 提示符：不要乱输命令。用启动 U 盘进 Debian 救援模式（Rescue mode）重装 GRUB。\n" +
        "3. Windows 进不去/蓝屏：用 Windows 安装 U 盘进恢复环境→启动修复；提示 BitLocker 就输入事先保存的恢复密钥。\n" +
        "4. 两个系统都进不去：U 盘启动 Live 系统，先把重要数据拷出来抢救，再谈修复/重装。\n" +
        "5. 立即停止并联系卖家：分区表损坏提示、磁盘异响/检测不到硬盘、BitLocker 密钥找不到、数据没备份又提示格式化。";
}
