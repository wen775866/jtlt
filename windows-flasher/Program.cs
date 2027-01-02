using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

namespace JtltFlasher;

/// <summary>
/// 家庭 AI 管家 · Linux 启动盘制作工具。
/// 三个页签：双系统分区向导（只读检测+引导，不自动分区）；
/// 制作启动盘（把 Linux ISO 原始写入可移动 U 盘）；
/// 远程与 AI 配置（生成 jtlt-config.json，装好后 firstboot 应用）。
/// 不自动分区、不改 BIOS、不关 Secure Boot。
/// </summary>
internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }
}

internal sealed record UsbDisk(int DiskNumber, string Letters, long SizeBytes, string Label, string Model = "")
{
    public override string ToString()
    {
        var desc = string.IsNullOrWhiteSpace(Model) ? Label : Model;
        if (!string.IsNullOrWhiteSpace(Label) && !string.IsNullOrWhiteSpace(Model) &&
            !Model.Contains(Label, StringComparison.OrdinalIgnoreCase))
        {
            desc = $"{Model}（{Label}）";
        }
        var gb = SizeBytes / 1024.0 / 1024 / 1024;
        return string.IsNullOrWhiteSpace(desc)
            ? $"磁盘 {DiskNumber}  {Letters}  {gb:F1} GB"
            : $"磁盘 {DiskNumber}  {Letters}  {desc}  {gb:F1} GB";
    }
}

internal sealed record WriteProgress(string Phase, int Percent);

internal sealed class MainForm : Form
{
    private readonly ComboBox _diskBox = new() { DropDownStyle = ComboBoxStyle.DropDownList, Width = 500 };
    private readonly Button _refreshBtn = new() { Text = "刷新", Width = 70, Height = 28 };
    private readonly TextBox _isoBox = new() { Width = 490, ReadOnly = true, PlaceholderText = "点击「浏览…」或直接把 .iso 文件拖到窗口里" };
    private readonly Button _pickBtn = new() { Text = "浏览…", Width = 80, Height = 28 };
    private readonly TextBox _shaBox = new() { Width = 500, PlaceholderText = "可选：官方公布的 64 位 SHA256，填了就先校验再写入" };
    private readonly ProgressBar _progress = new() { Width = 570, Height = 22 };
    private readonly Label _status = new() { AutoSize = true, MaximumSize = new Size(570, 0), Margin = new Padding(3, 6, 3, 6) };
    private readonly Button _writeBtn = new() { Text = "写入启动盘", Width = 150, Height = 38 };
    private bool _isWriting;

    public MainForm()
    {
        Text = "家庭 AI 管家 · 双系统分区向导 + Linux 启动盘制作 + 远程/AI 配置";
        Width = 650;
        Height = 740;
        AutoScaleMode = AutoScaleMode.Dpi;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 10F);

        var tabs = new TabControl { Dock = DockStyle.Fill };
        var wizardTab = new TabPage("① 双系统分区向导");
        wizardTab.Controls.Add(new PartitionWizardPanel());
        var flashTab = new TabPage("② 制作启动盘");
        var configTab = new TabPage("③ 远程与 AI 配置");
        configTab.Controls.Add(new ConfigPanel());
        tabs.TabPages.Add(wizardTab);
        tabs.TabPages.Add(flashTab);
        tabs.TabPages.Add(configTab);
        Controls.Add(tabs);

        var layout = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            Padding = new Padding(18),
            WrapContents = false,
            AutoScroll = true,
            AllowDrop = true,
        };
        layout.DragEnter += OnIsoDragEnter;
        layout.DragDrop += OnIsoDragDrop;
        flashTab.AllowDrop = true;
        flashTab.DragEnter += OnIsoDragEnter;
        flashTab.DragDrop += OnIsoDragDrop;
        flashTab.Controls.Add(layout);

        layout.Controls.Add(new Label
        {
            Text = "第 1 步：选择 U 盘（只列出可移动 USB 磁盘，系统盘和固定硬盘不会出现）",
            AutoSize = true,
            MaximumSize = new Size(570, 0),
        });
        var diskRow = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
        diskRow.Controls.Add(_diskBox);
        _refreshBtn.Click += (_, _) => RefreshDisks();
        diskRow.Controls.Add(_refreshBtn);
        layout.Controls.Add(diskRow);

        layout.Controls.Add(new Label
        {
            Text = "第 2 步：选择 Linux ISO 文件（推荐 Debian 12/13 netinst 或 live 版，支持拖放）",
            AutoSize = true,
            MaximumSize = new Size(570, 0),
            Margin = new Padding(3, 10, 3, 2),
        });
        var isoRow = new FlowLayoutPanel { AutoSize = true, WrapContents = false };
        isoRow.Controls.Add(_isoBox);
        _pickBtn.Click += (_, _) =>
        {
            using var dlg = new OpenFileDialog { Filter = "ISO 镜像 (*.iso)|*.iso|所有文件 (*.*)|*.*" };
            if (dlg.ShowDialog() == DialogResult.OK) _isoBox.Text = dlg.FileName;
        };
        isoRow.Controls.Add(_pickBtn);
        layout.Controls.Add(isoRow);

        layout.Controls.Add(new Label
        {
            Text = "SHA256 校验（可选）",
            AutoSize = true,
            Margin = new Padding(3, 10, 3, 2),
        });
        layout.Controls.Add(_shaBox);

        var warning = new Label
        {
            AutoSize = true,
            MaximumSize = new Size(570, 0),
            Margin = new Padding(3, 10, 3, 10),
            ForeColor = Color.DarkRed,
            Text =
                "⚠ 写入会清空所选 U 盘的全部数据，无法恢复。\n" +
                "⚠ 装双系统前先去「① 双系统分区向导」页签：备份、保存 BitLocker 恢复密钥、\n" +
                "   关快速启动、压缩出至少 30GB 未分配空间，安装时只选这块空闲空间。\n" +
                "⚠ 本工具不自动分区、不改 BIOS、不关 Secure Boot。",
        };
        layout.Controls.Add(warning);

        _writeBtn.Click += async (_, _) => await WriteAsync();
        layout.Controls.Add(_writeBtn);
        layout.Controls.Add(_progress);
        layout.Controls.Add(_status);

        var guide = new Label
        {
            AutoSize = true,
            MaximumSize = new Size(570, 0),
            Margin = new Padding(3, 10, 3, 10),
            Text =
                "写完后：重启小主机，开机按 F12/F7/Del（各品牌不同）选 U 盘启动，\n" +
                "进 Debian 安装程序，分区时选「向导 - 使用最大的连续空闲空间」，\n" +
                "不要动 Windows/EFI/恢复分区。装好进系统后运行 linux/install.sh 一条命令装后端，\n" +
                "详见仓库 linux/README.md。\n" +
                "想预配置 Tailscale / 域名 / Worker AI / SSH，先去「③ 远程与 AI 配置」\n" +
                "生成 jtlt-config.json 另存到 U 盘，装后端时会自动应用。",
        };
        layout.Controls.Add(guide);

        RefreshDisks();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (_isWriting)
        {
            MessageBox.Show(
                "正在写入或校验 U 盘，请等完成后再关闭窗口，以免损坏 U 盘数据。",
                "正在操作", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            e.Cancel = true;
            return;
        }
        base.OnFormClosing(e);
    }

    private void OnIsoDragEnter(object? sender, DragEventArgs e)
    {
        if (_isWriting || e.Data?.GetDataPresent(DataFormats.FileDrop) != true)
        {
            e.Effect = DragDropEffects.None;
            return;
        }
        e.Effect = DragDropEffects.Copy;
    }

    private void OnIsoDragDrop(object? sender, DragEventArgs e)
    {
        if (_isWriting || e.Data?.GetData(DataFormats.FileDrop) is not string[] files || files.Length == 0)
            return;
        var path = files[0];
        if (!File.Exists(path)) return;
        _isoBox.Text = path;
        if (!path.EndsWith(".iso", StringComparison.OrdinalIgnoreCase))
        {
            _status.Text = "已选中文件（非 .iso 后缀），写入前会自动检查 ISO9660 标识。";
        }
        else
        {
            var sizeMb = new FileInfo(path).Length / 1024.0 / 1024.0;
            _status.Text = $"已选择：{Path.GetFileName(path)}（{sizeMb:F0} MB）";
        }
    }

    private void SetControlsEnabled(bool enabled)
    {
        _diskBox.Enabled = enabled;
        _refreshBtn.Enabled = enabled;
        _pickBtn.Enabled = enabled;
        _shaBox.Enabled = enabled;
        _writeBtn.Enabled = enabled;
    }

    private void RefreshDisks()
    {
        _diskBox.Items.Clear();
        foreach (var disk in DiskIo.ListRemovableDisks())
            _diskBox.Items.Add(disk);
        // 只有一个盘才自动选中；多个盘必须用户自己核对容量/盘符再选，防写错盘
        if (_diskBox.Items.Count == 1) _diskBox.SelectedIndex = 0;
        _status.Text = _diskBox.Items.Count == 0
            ? "没检测到可移动 U 盘。插上普通 U 盘后点「刷新」。（移动硬盘盒类设备不会被列出，请换普通 U 盘）"
            : _diskBox.Items.Count == 1
                ? "检测到 1 个可移动磁盘，已选中，请核对型号、容量和盘符。"
                : $"检测到 {_diskBox.Items.Count} 个可移动磁盘，请自己核对型号/容量/盘符后选择，不要选错。";
    }

    private async Task WriteAsync()
    {
        if (!PartitionWizardPanel.AllConfirmed)
        {
            MessageBox.Show(
                PartitionWizardPanel.DetectionBlockers.Length > 0
                    ? "自动检测有红项未处理，已拦截写入：" + PartitionWizardPanel.DetectionBlockers +
                      "\n\n先去「① 双系统分区向导」页签处理，处理后点「重新检测」，红项消失且清单全勾才能写入。"
                    : "安全检查清单还没全部确认，已拦截写入。\n\n先去「① 双系统分区向导」页签，逐项核对并勾选：\n备份、BitLocker 恢复密钥、关快速启动、接通电源、磁盘健康、分区红线等。\n全部确认后才能写入启动盘，防止装完进不了系统。",
                "检查清单未完成", MessageBoxButtons.OK, MessageBoxIcon.Stop);
            return;
        }
        if (_diskBox.SelectedItem is not UsbDisk disk)
        {
            MessageBox.Show("先选择 U 盘。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        var iso = _isoBox.Text.Trim();
        if (!File.Exists(iso))
        {
            MessageBox.Show("先选择存在的 ISO 文件。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        var isoSize = new FileInfo(iso).Length;
        if (isoSize <= 0)
        {
            MessageBox.Show("所选 ISO 文件是空的，请重新选择或重新下载。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (isoSize > disk.SizeBytes)
        {
            MessageBox.Show("ISO 比 U 盘还大，换个大一点的 U 盘。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }

        var expectedSha = string.Concat(_shaBox.Text.Where(c => !char.IsWhiteSpace(c))).ToLowerInvariant();
        if (expectedSha.Length > 0 && (expectedSha.Length != 64 || !expectedSha.All(Uri.IsHexDigit)))
        {
            MessageBox.Show("SHA256 格式不正确：请粘贴 64 位十六进制校验值，或留空跳过。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }

        if (!DiskIo.LooksLikeIso9660(iso))
        {
            var go = MessageBox.Show(
                "这个文件不像标准 Linux ISO 镜像（没找到 ISO9660 标识）。\n选错文件写完也启动不了。确定还要继续吗？",
                "镜像可能不对", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
            if (go != DialogResult.Yes) return;
        }

        var confirm1 = MessageBox.Show(
            $"即将清空并写入：\n{disk}\n\nU 盘上的全部数据都会消失，无法恢复。\n确定这是你要用的 U 盘吗？",
            "第一次确认", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
        if (confirm1 != DialogResult.Yes) return;

        using var typeDlg = new ConfirmTypeDialog(disk);
        if (typeDlg.ShowDialog(this) != DialogResult.OK) return;

        _isWriting = true;
        SetControlsEnabled(false);
        _progress.Value = 0;
        try
        {
            if (expectedSha.Length > 0)
            {
                _status.Text = "正在校验 ISO 的 SHA256…";
                var actual = await Task.Run(() => DiskIo.Sha256OfFile(iso));
                if (!string.Equals(actual, expectedSha, StringComparison.OrdinalIgnoreCase))
                {
                    MessageBox.Show($"SHA256 不一致，已停止写入。\n实际值：{actual}\n请重新下载 ISO。",
                        "校验失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    _status.Text = "SHA256 校验失败，已停止写入。";
                    return;
                }
                _status.Text = "SHA256 校验通过，开始写入…";
            }

            var progress = new Progress<WriteProgress>(p =>
            {
                _progress.Value = Math.Clamp(p.Percent, 0, 100);
                _status.Text = $"{p.Phase} {p.Percent}%（不要拔 U 盘）";
            });
            await Task.Run(() => DiskIo.WriteIsoToDisk(iso, disk, expectedSha, progress));

            _progress.Value = 100;
            _status.Text = "写入完成并已读回校验。可以安全弹出 U 盘，再重启选 U 盘启动装双系统。";
            MessageBox.Show(
                "启动盘制作完成（已读回校验）。\n\n" +
                "⚠ Windows 若弹出「使用驱动器前需要格式化」，千万别点格式化，点「取消」——点了启动盘就毁了。\n\n" +
                "重启小主机，按启动菜单键（F12/F7/Del）选 U 盘启动。\n" +
                "装系统时选「向导 - 使用最大的连续空闲空间」，不要动 Windows 分区。",
                "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        catch (Exception ex)
        {
            _status.Text = "写入失败：" + ex.Message;
            MessageBox.Show("写入失败：" + ex.Message + "\n\n常见原因：U 盘被占用、杀毒软件拦截、U 盘损坏。换个 USB 口或 U 盘再试。",
                "失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        finally
        {
            _isWriting = false;
            SetControlsEnabled(true);
        }
    }
}

/// <summary>要求用户手动输入「写入」二字，防止误点。</summary>
internal sealed class ConfirmTypeDialog : Form
{
    public ConfirmTypeDialog(UsbDisk disk)
    {
        Text = "第二次确认";
        Width = 480;
        Height = 215;
        AutoScaleMode = AutoScaleMode.Dpi;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterParent;
        MaximizeBox = false;
        MinimizeBox = false;
        Font = new Font("Microsoft YaHei UI", 10F);

        var label = new Label
        {
            Left = 14,
            Top = 12,
            Width = 440,
            AutoSize = true,
            MaximumSize = new Size(440, 0),
            Text = $"目标：{disk}\n双系统已备份？BitLocker 恢复密钥保存了？\n确认无误，在下面输入「写入」两个字：",
        };
        var input = new TextBox { Left = 14, Top = 104, Width = 210 };
        var ok = new Button { Text = "确定写入", Left = 236, Top = 102, Width = 106, Height = 30, Enabled = false };
        var cancel = new Button { Text = "取消", Left = 352, Top = 102, Width = 86, Height = 30, DialogResult = DialogResult.Cancel };
        input.TextChanged += (_, _) => ok.Enabled = input.Text.Trim() == "写入";
        ok.Click += (_, _) => { DialogResult = DialogResult.OK; Close(); };
        Controls.AddRange(new Control[] { label, input, ok, cancel });
        AcceptButton = ok;
        CancelButton = cancel;
    }
}

internal static class DiskIo
{
    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    private const uint FileShareRead = 0x00000001;
    private const uint FileShareWrite = 0x00000002;
    private const uint FileFlagWriteThrough = 0x80000000;
    private const uint OpenExisting = 3;
    private const uint IoctlStorageGetDeviceNumber = 0x002D1080;
    private const uint IoctlStorageQueryProperty = 0x002D1400;
    private const uint FsctlLockVolume = 0x00090018;
    private const uint FsctlDismountVolume = 0x00090020;
    private const uint IoctlDiskGetLengthInfo = 0x0007405C;

    [StructLayout(LayoutKind.Sequential)]
    private struct StorageDeviceNumber
    {
        public uint DeviceType;
        public uint DeviceNumber;
        public uint PartitionNumber;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StoragePropertyQuery
    {
        public int PropertyId;
        public int QueryType;
        public byte AdditionalParameters;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(
        string fileName, uint desiredAccess, uint shareMode, IntPtr securityAttributes,
        uint creationDisposition, uint flagsAndAttributes, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(
        SafeFileHandle device, uint ioControlCode, IntPtr inBuffer, uint inBufferSize,
        IntPtr outBuffer, uint outBufferSize, out uint bytesReturned, IntPtr overlapped);

    /// <summary>只列可移动磁盘；固定硬盘（含系统盘）永远不出现。</summary>
    public static List<UsbDisk> ListRemovableDisks()
    {
        var byDisk = new Dictionary<int, (List<string> Letters, long Size, string Label)>();
        foreach (var drive in DriveInfo.GetDrives())
        {
            if (drive.DriveType != DriveType.Removable) continue;
            var letter = drive.Name.TrimEnd('\\');
            var number = GetDiskNumber(letter);
            if (number < 0) continue;
            long size = 0;
            string label = "";
            try { size = drive.TotalSize; label = drive.VolumeLabel; } catch { /* 未格式化时忽略 */ }
            if (!byDisk.TryGetValue(number, out var entry))
                entry = (new List<string>(), size, label);
            entry.Letters.Add(letter);
            if (size > entry.Size) entry.Size = size;
            if (string.IsNullOrEmpty(entry.Label) && !string.IsNullOrEmpty(label)) entry.Label = label;
            byDisk[number] = entry;
        }
        var result = new List<UsbDisk>();
        foreach (var (number, entry) in byDisk.OrderBy(kv => kv.Key))
        {
            // 容量用物理盘大小：做过启动盘的 U 盘卷大小只有几 MB，用卷大小会误拒
            var phys = GetPhysicalDiskSize(number);
            var size = phys > 0 ? phys : entry.Size;
            var model = GetDiskModel(number);
            result.Add(new UsbDisk(number, string.Join(" ", entry.Letters), size, entry.Label, model));
        }
        return result;
    }

    private static int GetDiskNumber(string driveLetter)
    {
        using var handle = CreateFile($@"\\.\{driveLetter}", 0,
            FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
        if (handle.IsInvalid) return -1;
        var size = Marshal.SizeOf<StorageDeviceNumber>();
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!DeviceIoControl(handle, IoctlStorageGetDeviceNumber, IntPtr.Zero, 0,
                    buffer, (uint)size, out _, IntPtr.Zero))
                return -1;
            var info = Marshal.PtrToStructure<StorageDeviceNumber>(buffer);
            return (int)info.DeviceNumber;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static long GetPhysicalDiskSize(int diskNumber)
    {
        using var handle = CreateFile($@"\\.\PhysicalDrive{diskNumber}", 0,
            FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
        if (handle.IsInvalid) return 0;
        var buffer = Marshal.AllocHGlobal(8);
        try
        {
            return DeviceIoControl(handle, IoctlDiskGetLengthInfo, IntPtr.Zero, 0,
                buffer, 8, out _, IntPtr.Zero)
                ? Marshal.ReadInt64(buffer)
                : 0;
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    /// <summary>只读获取硬件厂商与型号，方便区分多个同容量 U 盘；失败时静默返回空串。</summary>
    private static string GetDiskModel(int diskNumber)
    {
        try
        {
            using var handle = CreateFile($@"\\.\PhysicalDrive{diskNumber}", 0,
                FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
            if (handle.IsInvalid) return "";
            var query = new StoragePropertyQuery { PropertyId = 0, QueryType = 0 };
            var querySize = Marshal.SizeOf<StoragePropertyQuery>();
            var queryBuf = Marshal.AllocHGlobal(querySize);
            const int outSize = 1024;
            var outBuf = Marshal.AllocHGlobal(outSize);
            try
            {
                Marshal.StructureToPtr(query, queryBuf, false);
                if (!DeviceIoControl(handle, IoctlStorageQueryProperty, queryBuf, (uint)querySize,
                        outBuf, outSize, out var bytesReturned, IntPtr.Zero) || bytesReturned < 36)
                    return "";
                var vendorOff = Marshal.ReadInt32(outBuf, 12);
                var productOff = Marshal.ReadInt32(outBuf, 16);
                string ReadAscii(int offset)
                {
                    if (offset <= 0 || offset >= bytesReturned) return "";
                    int maxLen = (int)bytesReturned - offset;
                    int len = 0;
                    while (len < maxLen && Marshal.ReadByte(outBuf, offset + len) != 0) len++;
                    return len == 0 ? "" : (Marshal.PtrToStringAnsi(IntPtr.Add(outBuf, offset), len) ?? "").Trim();
                }
                return $"{ReadAscii(vendorOff)} {ReadAscii(productOff)}".Trim();
            }
            finally
            {
                Marshal.FreeHGlobal(queryBuf);
                Marshal.FreeHGlobal(outBuf);
            }
        }
        catch
        {
            return "";
        }
    }

    /// <summary>ISO9660 主卷描述符在 32KB 处，标识 "CD001"；Debian 混合镜像都有。</summary>
    public static bool LooksLikeIso9660(string path)
    {
        try
        {
            using var stream = File.OpenRead(path);
            if (stream.Length < 32768 + 6) return false;
            stream.Seek(32768 + 1, SeekOrigin.Begin);
            var buf = new byte[5];
            return stream.Read(buf, 0, 5) == 5 &&
                   System.Text.Encoding.ASCII.GetString(buf) == "CD001";
        }
        catch { return false; }
    }

    public static string Sha256OfFile(string path)
    {
        using var stream = File.OpenRead(path);
        return Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
    }

    /// <summary>写入前再次确认目标磁盘仍为可移动盘且非系统/固定盘，锁定并卸载卷后原始写入 ISO。</summary>
    public static void WriteIsoToDisk(string isoPath, UsbDisk expected, string knownIsoSha, IProgress<WriteProgress> progress)
    {
        var diskNumber = expected.DiskNumber;
        var isoLen = new FileInfo(isoPath).Length;
        if (isoLen <= 0)
            throw new IOException("ISO 文件为空，已取消写入。");

        // 在锁定/卸载卷之前复核身份，避免对已卸载卷查询容量/盘符引发异常
        var now = ListRemovableDisks().FirstOrDefault(d => d.DiskNumber == diskNumber);
        if (now == null || now.Letters != expected.Letters ||
            (expected.SizeBytes > 0 && now.SizeBytes > 0 && now.SizeBytes != expected.SizeBytes))
            throw new IOException("目标 U 盘和确认时不一致（可能中途换了盘），已拦截。请点「刷新」重新选择确认。");

        var systemLetter = (Path.GetPathRoot(Environment.SystemDirectory) ?? "C:\\").TrimEnd('\\');
        var volumeHandles = new List<SafeFileHandle>();
        try
        {
            var foundRemovable = false;
            foreach (var drive in DriveInfo.GetDrives())
            {
                var letter = drive.Name.TrimEnd('\\');
                var num = GetDiskNumber(letter);
                if (num != diskNumber) continue;
                if (drive.DriveType != DriveType.Removable ||
                    string.Equals(letter, systemLetter, StringComparison.OrdinalIgnoreCase))
                {
                    throw new IOException($"已拦截写入：磁盘 {diskNumber} 包含非可移动或系统分区（{letter}）。");
                }
                foundRemovable = true;
                var handle = CreateFile($@"\\.\{letter}", GenericRead | GenericWrite,
                    FileShareRead | FileShareWrite, IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
                if (handle.IsInvalid)
                    throw new IOException($"无法打开 U 盘分区 {letter}（错误码 {Marshal.GetLastWin32Error()}），请关闭正在浏览该 U 盘的窗口后重试。");
                if (!DeviceIoControl(handle, FsctlLockVolume, IntPtr.Zero, 0, IntPtr.Zero, 0, out _, IntPtr.Zero))
                {
                    var err = Marshal.GetLastWin32Error();
                    handle.Dispose();
                    throw new IOException($"无法锁定 U 盘分区 {letter}（错误码 {err}），请关闭占用该 U 盘的程序或杀毒软件后重试。");
                }
                if (!DeviceIoControl(handle, FsctlDismountVolume, IntPtr.Zero, 0, IntPtr.Zero, 0, out _, IntPtr.Zero))
                {
                    var err = Marshal.GetLastWin32Error();
                    handle.Dispose();
                    throw new IOException($"无法卸载 U 盘分区 {letter}（错误码 {err}），请先关闭资源管理器中的 U 盘窗口后重试。");
                }
                volumeHandles.Add(handle);
            }
            if (!foundRemovable)
                throw new IOException($"未再检测到可移动磁盘 {diskNumber}（可能已拔出或编号变化），请点「刷新」重新选择。");

            var physSize = GetPhysicalDiskSize(diskNumber);
            if (physSize > 0 && isoLen > physSize)
                throw new IOException("ISO 文件大于目标 U 盘实际容量，已停止写入。");

            string expectedSha = knownIsoSha;
            using var writeSha = string.IsNullOrEmpty(expectedSha) ? SHA256.Create() : null;
            // WriteThrough 确保数据直达设备而不是只停在系统写入缓存；独立作用域保证校验前写句柄已彻底关闭
            using (var diskHandle = CreateFile($@"\\.\PhysicalDrive{diskNumber}",
                GenericRead | GenericWrite, FileShareRead | FileShareWrite,
                IntPtr.Zero, OpenExisting, FileFlagWriteThrough, IntPtr.Zero))
            {
                if (diskHandle.IsInvalid)
                    throw new IOException($"打不开磁盘 {diskNumber}（错误码 {Marshal.GetLastWin32Error()}），请以管理员身份运行。");

                using var diskStream = new FileStream(diskHandle, FileAccess.Write, 4096, false);
                using var isoStream = File.OpenRead(isoPath);
                var buffer = new byte[1024 * 1024];
                long written = 0;
                var lastPct = -1;
                while (true)
                {
                    int read = 0;
                    while (read < buffer.Length)
                    {
                        var n = isoStream.Read(buffer, read, buffer.Length - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    if (read == 0) break;
                    writeSha?.TransformBlock(buffer, 0, read, null, 0);
                    var toWrite = read;
                    if (toWrite % 512 != 0)
                    {
                        toWrite = (toWrite / 512 + 1) * 512;
                        Array.Clear(buffer, read, toWrite - read);
                    }
                    diskStream.Write(buffer, 0, toWrite);
                    written += read;
                    var pct = (int)(written * 100 / isoLen);
                    if (pct != lastPct)
                    {
                        progress.Report(new WriteProgress("正在写入…", pct));
                        lastPct = pct;
                    }
                }
                diskStream.Flush(true);
            }
            if (writeSha != null)
            {
                writeSha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
                expectedSha = Convert.ToHexString(writeSha.Hash!).ToLowerInvariant();
            }

            // 读回校验：严格按 512 字节扇区对齐读取，防止非 512 整数倍 ISO 在裸盘读取时报错
            using var verifyHandle = CreateFile($@"\\.\PhysicalDrive{diskNumber}",
                GenericRead, FileShareRead | FileShareWrite,
                IntPtr.Zero, OpenExisting, 0, IntPtr.Zero);
            if (verifyHandle.IsInvalid)
                throw new IOException("写入后读回校验打不开 U 盘，请换个 U 盘重试。");
            using var verifyStream = new FileStream(verifyHandle, FileAccess.Read, 4096, false);
            using var readSha = SHA256.Create();
            var remaining = isoLen;
            long verified = 0;
            var lastVerifyPct = -1;
            var vbuf = new byte[1024 * 1024];
            while (remaining > 0)
            {
                var logicalWant = (int)Math.Min(vbuf.Length, remaining);
                var sectorWant = logicalWant % 512 == 0
                    ? logicalWant
                    : Math.Min(vbuf.Length, (logicalWant / 512 + 1) * 512);
                var got = verifyStream.Read(vbuf, 0, sectorWant);
                if (got <= 0)
                    throw new IOException("读回校验时 U 盘提前结束，写入可能不完整，请换个 U 盘重试。");
                var hashLen = (int)Math.Min(got, remaining);
                readSha.TransformBlock(vbuf, 0, hashLen, null, 0);
                remaining -= hashLen;
                verified += hashLen;
                var pct = (int)(verified * 100 / isoLen);
                if (pct != lastVerifyPct)
                {
                    progress.Report(new WriteProgress("正在读回校验…", pct));
                    lastVerifyPct = pct;
                }
            }
            readSha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
            var readBack = Convert.ToHexString(readSha.Hash!).ToLowerInvariant();
            if (!string.Equals(readBack, expectedSha, StringComparison.OrdinalIgnoreCase))
                throw new IOException("读回校验不一致，U 盘可能损坏或写入被拦截，请换个 U 盘重新制作。");
        }
        finally
        {
            foreach (var handle in volumeHandles) handle.Dispose();
        }
    }
}
