using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace JtltFlasher;

/// <summary>
/// ③ 远程与 AI 配置页签：生成 jtlt-config.json 预配置文件。
/// 全部可选，填了才启用。启动盘是 ISO 原始写入、没有可写分区，
/// 所以配置文件单独保存（建议存到另一只 U 盘或电脑），Debian 装好后
/// 插上 U 盘运行 linux/install.sh 会自动找到并应用（linux/firstboot.sh）。
/// ⚠ 文件含密钥，界面明示保管，装完删除 U 盘副本。
/// 不内置任何人的密钥/公钥，全部由客户自己填。
/// </summary>
internal sealed class ConfigPanel : Panel
{
    private const string DefaultAiModel = "@cf/meta/llama-3.1-8b-instruct";

    private readonly TextBox _tsKey = new() { Width = 540, UseSystemPasswordChar = true, PlaceholderText = "tskey-auth-…（不填跳过）" };
    private readonly TextBox _tsHost = new() { Width = 540, PlaceholderText = "小主机在 Tailscale 里的名字，如 jtlt-home（可选）" };
    private readonly TextBox _cfDomain = new() { Width = 540, PlaceholderText = "如 home.example.com（可选，仅记录提示）" };
    private readonly TextBox _cfTunnelToken = new() { Width = 540, UseSystemPasswordChar = true, PlaceholderText = "Cloudflare Tunnel token（不填跳过）" };
    private readonly TextBox _aiAccount = new() { Width = 540, PlaceholderText = "Cloudflare Account ID（不填跳过）" };
    private readonly TextBox _aiToken = new() { Width = 540, UseSystemPasswordChar = true, PlaceholderText = "Workers AI API Token（最小权限，只给 Workers AI）" };
    private readonly TextBox _aiModel = new() { Width = 540, Text = DefaultAiModel };
    private readonly TextBox _sshKey = new() { Width = 540, PlaceholderText = "ssh-ed25519 AAAA…（不填不开 SSH，默认关闭）" };
    private readonly TextBox _sshUser = new() { Width = 540, PlaceholderText = "SSH 登录的 Linux 用户名，如你装 Debian 时建的用户" };
    private readonly CheckBox _showSecrets = new() { Text = "显示密钥内容（默认掩码，方便核对）", AutoSize = true };
    private readonly Button _openDirBtn = new() { Text = "打开保存目录", Width = 120, Height = 36, Enabled = false };
    private readonly Label _status = new() { AutoSize = true, MaximumSize = new Size(560, 0), Margin = new Padding(3, 6, 3, 6) };
    private string? _lastSavedPath;

    public ConfigPanel()
    {
        Dock = DockStyle.Fill;
        var layout = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.TopDown,
            Padding = new Padding(18),
            WrapContents = false,
            AutoScroll = true,
        };
        Controls.Add(layout);

        void AddLabel(string text, bool bold = false, int topMargin = 4)
        {
            layout.Controls.Add(new Label
            {
                Text = text,
                AutoSize = true,
                MaximumSize = new Size(560, 0),
                Margin = new Padding(3, topMargin, 3, 2),
                Font = bold
                    ? new Font("Microsoft YaHei UI", 10.5F, FontStyle.Bold)
                    : new Font("Microsoft YaHei UI", 9.5F),
            });
        }

        AddLabel("远程与 AI 预配置（全部可选，填了才启用）", bold: true, topMargin: 0);
        AddLabel(
            "生成 jtlt-config.json：Debian 装好后把文件拷到 U 盘插上小主机，运行 linux/install.sh 会自动应用。" +
            "启动盘本身是只读镜像，配置文件请另存（另一只 U 盘或电脑里），不要指望写进启动盘。");

        _showSecrets.CheckedChanged += (_, _) =>
        {
            var mask = !_showSecrets.Checked;
            _tsKey.UseSystemPasswordChar = mask;
            _cfTunnelToken.UseSystemPasswordChar = mask;
            _aiToken.UseSystemPasswordChar = mask;
        };
        _showSecrets.Margin = new Padding(3, 6, 3, 2);
        layout.Controls.Add(_showSecrets);

        AddLabel("1）Tailscale 组网（异地连回家）", bold: true, topMargin: 10);
        AddLabel(
            "获取：login.tailscale.com 登录 → Settings → Keys → Generate auth key（建议一次性、带过期）。" +
            "加入的是你自己的 tailnet，APK 之后可用 Tailscale IP（100.x.x.x）绑定。");
        layout.Controls.Add(_tsKey);
        layout.Controls.Add(_tsHost);

        AddLabel("2）Cloudflare 域名（Tunnel）", bold: true, topMargin: 10);
        AddLabel(
            "获取：Cloudflare 后台 → Zero Trust → Networks → Tunnels → Create tunnel，公共主机名指向 http://localhost:3000，" +
            "复制安装命令里的 token 填下面（整条命令粘进来也会自动帮你提取）。域名会公开可达，配对码和令牌别外泄。");
        layout.Controls.Add(_cfDomain);
        layout.Controls.Add(_cfTunnelToken);

        AddLabel("3）Worker AI（提醒理解增强 + 聊天助手）", bold: true, topMargin: 10);
        AddLabel(
            "获取：Cloudflare 后台右侧看 Account ID；My Profile → API Tokens 建最小权限令牌，只给 Account > Workers AI。" +
            "也可装好后在 APK 设置里填，这里预填只是省一步。");
        layout.Controls.Add(_aiAccount);
        layout.Controls.Add(_aiToken);
        layout.Controls.Add(_aiModel);

        AddLabel("4）SSH 远程维护（给维护者远程连接）", bold: true, topMargin: 10);
        AddLabel(
            "⚠ 默认关闭。填了公钥才装 openssh-server 并允许对应私钥登录——谁持有私钥谁就能登录这台小主机，" +
            "只填你信任的人（或你自己）的公钥。关闭：删 authorized_keys 对应行，或 sudo systemctl disable --now ssh。建议只经 Tailscale 连。");
        layout.Controls.Add(_sshKey);
        layout.Controls.Add(_sshUser);

        var btnRow = new FlowLayoutPanel { AutoSize = true, Margin = new Padding(0, 12, 0, 4) };
        var saveBtn = new Button { Text = "生成 jtlt-config.json…", Width = 185, Height = 36 };
        saveBtn.Click += (_, _) => SaveConfig();
        var loadBtn = new Button { Text = "载入现有配置…", Width = 130, Height = 36 };
        loadBtn.Click += (_, _) => LoadConfig();
        var clearBtn = new Button { Text = "清空", Width = 76, Height = 36 };
        clearBtn.Click += (_, _) => ClearFields();
        _openDirBtn.Click += (_, _) => OpenSavedDir();
        btnRow.Controls.AddRange(new Control[] { saveBtn, loadBtn, clearBtn, _openDirBtn });
        layout.Controls.Add(btnRow);
        layout.Controls.Add(_status);
    }

    private void ClearFields()
    {
        var go = MessageBox.Show("确定清空本页已填写的所有配置项吗？", "清空确认",
            MessageBoxButtons.YesNo, MessageBoxIcon.Question);
        if (go != DialogResult.Yes) return;
        _tsKey.Clear();
        _tsHost.Clear();
        _cfDomain.Clear();
        _cfTunnelToken.Clear();
        _aiAccount.Clear();
        _aiToken.Clear();
        _aiModel.Text = DefaultAiModel;
        _sshKey.Clear();
        _sshUser.Clear();
        _status.Text = "已清空。";
    }

    private void LoadConfig()
    {
        using var dlg = new OpenFileDialog
        {
            Filter = "jtlt 配置 (*.json)|*.json|所有文件 (*.*)|*.*",
            Title = "载入现有的 jtlt-config.json",
        };
        if (dlg.ShowDialog() != DialogResult.OK) return;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(dlg.FileName, Encoding.UTF8));
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                throw new InvalidDataException("文件顶层不是 JSON 对象。");
            string GetStr(JsonElement el, string name) =>
                el.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String
                    ? prop.GetString()?.Trim() ?? ""
                    : "";
            _tsKey.Text = GetStr(root, "tailscale_auth_key");
            _tsHost.Text = GetStr(root, "tailscale_hostname");
            _cfDomain.Text = GetStr(root, "cloudflare_domain");
            _cfTunnelToken.Text = GetStr(root, "cloudflare_tunnel_token");
            if (root.TryGetProperty("worker_ai", out var wa) && wa.ValueKind == JsonValueKind.Object)
            {
                _aiAccount.Text = GetStr(wa, "account_id");
                _aiToken.Text = GetStr(wa, "api_token");
                var model = GetStr(wa, "model");
                _aiModel.Text = model.Length > 0 ? model : DefaultAiModel;
            }
            else
            {
                _aiAccount.Clear();
                _aiToken.Clear();
                _aiModel.Text = DefaultAiModel;
            }
            _sshKey.Text = GetStr(root, "ssh_public_key");
            _sshUser.Text = GetStr(root, "ssh_user");
            _lastSavedPath = dlg.FileName;
            _openDirBtn.Enabled = true;
            _status.Text = $"已载入：{dlg.FileName}（修改后点「生成 jtlt-config.json…」重新保存）";
        }
        catch (Exception ex)
        {
            MessageBox.Show("载入失败：" + ex.Message, "失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void OpenSavedDir()
    {
        if (string.IsNullOrEmpty(_lastSavedPath)) return;
        try
        {
            var dir = Path.GetDirectoryName(_lastSavedPath);
            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{_lastSavedPath}\"")
                {
                    UseShellExecute = true
                });
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show("打开目录失败：" + ex.Message, "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static string NormalizeDomain(string raw)
    {
        var d = raw.Trim();
        if (d.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) d = d[8..];
        else if (d.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) d = d[7..];
        var slash = d.IndexOf('/');
        if (slash >= 0) d = d[..slash];
        return d.Trim().TrimEnd('.');
    }

    private static string TryExtractTunnelToken(string raw)
    {
        var t = raw.Trim();
        // 兼容直接粘贴 Cloudflare 后台整条安装命令（cloudflared service install <token>）
        var m = Regex.Match(t, @"--token\s+([A-Za-z0-9._=-]+)|install\s+([A-Za-z0-9._=-]{40,})");
        if (m.Success)
            return m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
        return t;
    }

    private void SaveConfig()
    {
        var tsKey = _tsKey.Text.Trim();
        var tsHost = _tsHost.Text.Trim();
        var cfDomain = NormalizeDomain(_cfDomain.Text);
        var cfToken = TryExtractTunnelToken(_cfTunnelToken.Text);
        if (cfToken != _cfTunnelToken.Text.Trim())
        {
            var useExtracted = MessageBox.Show(
                "检测到你粘贴的是完整的 cloudflared 安装命令，已自动提取出其中的 token。\n是否只保留 token 并继续？",
                "自动提取 token", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (useExtracted != DialogResult.Yes) return;
            _cfTunnelToken.Text = cfToken;
        }
        if (cfDomain != _cfDomain.Text.Trim()) _cfDomain.Text = cfDomain;

        var aiAccount = _aiAccount.Text.Trim();
        var aiToken = _aiToken.Text.Trim();
        var aiModel = _aiModel.Text.Trim();
        var sshKey = _sshKey.Text.Trim();
        var sshUser = _sshUser.Text.Trim();

        // 与 backend/jtltConfig.ts 和 linux/firstboot.sh 保持完全一致的校验规则
        string? error = null;
        if (tsKey.Length > 0 && (tsKey.Length > 200 || !Regex.IsMatch(tsKey, @"^tskey-[A-Za-z0-9-]+$")))
            error = "Tailscale auth key 格式不对：应以 tskey- 开头，仅含字母、数字和连字符（不超过 200 字）。";
        else if (tsHost.Length > 0 && (tsHost.Length > 63 || !Regex.IsMatch(tsHost, @"^[A-Za-z0-9-]+$")))
            error = "Tailscale 名字只能含字母、数字和连字符，且不超过 63 字。";
        else if (cfToken.Length > 0 && (cfToken.Length > 2000 || cfToken.Any(char.IsWhiteSpace)))
            error = "Cloudflare Tunnel token 不应包含空格或换行，请只粘贴 token 字符串。";
        else if (cfDomain.Length > 0 && (cfDomain.Length > 253 || !Regex.IsMatch(cfDomain, @"^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")))
            error = "Cloudflare 域名格式不对，例如 home.example.com。";
        else if (cfDomain.Length > 0 && cfToken.Length == 0)
            error = "填了 Cloudflare 域名还要同时填 Tunnel token，否则隧道不会启动；不用域名请把两项都留空。";
        else if ((aiAccount.Length > 0) != (aiToken.Length > 0))
            error = "Worker AI 的 Account ID 和 API Token 要一起填，或都留空跳过。";
        else if (aiAccount.Length > 0 && (aiAccount.Length > 64 || !Regex.IsMatch(aiAccount, @"^[A-Za-z0-9_-]+$")))
            error = "Cloudflare Account ID 格式不对：仅含字母、数字、下划线或连字符。";
        else if (aiToken.Length > 0 && (aiToken.Length > 500 || aiToken.Any(char.IsWhiteSpace)))
            error = "Workers AI API Token 不应包含空格或换行。";
        else if (aiModel.Length > 200 || aiModel.Any(char.IsWhiteSpace))
            error = "Workers AI 模型名不应包含空格或换行。";
        else if (sshKey.Length > 0 && (sshKey.Length > 2000 || !IsValidSshPublicKey(sshKey)))
            error = "SSH 公钥格式不对：应为单行，以 ssh-ed25519 / ssh-rsa / ecdsa- 等开头，后跟完整的 Base64 公钥内容。";
        else if (sshKey.Length > 0 && sshUser.Length == 0)
            error = "填了 SSH 公钥还要填登录用户名（装 Debian 时建的普通用户，不要填 root）。";
        else if (sshUser == "root")
            error = "为安全不给 root 开公钥登录，请填普通用户名。";
        else if (sshUser.Length > 0 && (sshUser.Length > 32 || !Regex.IsMatch(sshUser, @"^[a-z_][a-z0-9_-]*$")))
            error = "SSH 用户名格式不对：须以小写字母或下划线开头，仅含小写字母、数字、下划线或连字符（不超过 32 字）。";

        if (error != null)
        {
            MessageBox.Show(error, "配置有误", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }

        var anyFilled = tsKey.Length + cfToken.Length + aiAccount.Length + sshKey.Length > 0;
        if (!anyFilled)
        {
            var go = MessageBox.Show(
                "四项都没填，生成的文件等于空配置（全部跳过）。确定还要生成吗？",
                "空配置", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (go != DialogResult.Yes) return;
        }

        using var dlg = new SaveFileDialog
        {
            Filter = "jtlt 配置 (*.json)|*.json",
            FileName = "jtlt-config.json",
            Title = "保存预配置文件（含密钥，请存到保管好的 U 盘/位置）",
        };
        if (dlg.ShowDialog() != DialogResult.OK) return;

        var cfg = new Dictionary<string, object?> { ["version"] = 1 };
        if (tsKey.Length > 0) cfg["tailscale_auth_key"] = tsKey;
        if (tsHost.Length > 0) cfg["tailscale_hostname"] = tsHost;
        if (cfToken.Length > 0) cfg["cloudflare_tunnel_token"] = cfToken;
        if (cfDomain.Length > 0) cfg["cloudflare_domain"] = cfDomain;
        if (aiAccount.Length > 0)
        {
            cfg["worker_ai"] = new Dictionary<string, object?>
            {
                ["account_id"] = aiAccount,
                ["api_token"] = aiToken,
                ["model"] = aiModel.Length > 0 ? aiModel : DefaultAiModel,
            };
        }
        if (sshKey.Length > 0)
        {
            cfg["ssh_public_key"] = sshKey;
            cfg["ssh_user"] = sshUser;
        }

        try
        {
            var json = JsonSerializer.Serialize(cfg, new JsonSerializerOptions { WriteIndented = true });
            File.WriteAllText(dlg.FileName, json + "\n", new UTF8Encoding(false));
        }
        catch (Exception ex)
        {
            MessageBox.Show("保存失败：" + ex.Message, "失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        _lastSavedPath = dlg.FileName;
        _openDirBtn.Enabled = true;
        _status.Text =
            $"已保存：{dlg.FileName}\n" +
            "⚠ 文件含密钥，U 盘保管好；Debian 装好、install.sh 应用后删掉 U 盘副本。";
        MessageBox.Show(
            "配置文件已生成。\n\n" +
            "⚠ 里面含密钥（auth key / token / 公钥配置），请保管好这只 U 盘，\n" +
            "装完并确认生效后删除 U 盘上的副本。\n\n" +
            "用法：Debian 装好后插上存有 jtlt-config.json 的 U 盘，\n" +
            "运行 sudo bash linux/install.sh，会自动找到并应用；\n" +
            "也可手动 sudo bash linux/firstboot.sh <配置文件路径>。",
            "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private static bool IsValidSshPublicKey(string key)
    {
        if (key.Contains('\n') || key.Contains('\r')) return false;
        var parts = key.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 2 || parts[1].Length < 32) return false;
        var kinds = new[]
        {
            "ssh-ed25519", "ssh-rsa",
            "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521",
            "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com",
        };
        if (!kinds.Contains(parts[0])) return false;
        return parts[1].All(c => char.IsLetterOrDigit(c) || c == '+' || c == '/' || c == '=');
    }
}
