using System.Text;
using System.Text.Json;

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
    private readonly TextBox _tsKey = new() { Width = 520, PlaceholderText = "tskey-auth-…（不填跳过）" };
    private readonly TextBox _tsHost = new() { Width = 520, PlaceholderText = "小主机在 Tailscale 里的名字，如 jtlt-home（可选）" };
    private readonly TextBox _cfDomain = new() { Width = 520, PlaceholderText = "如 home.example.com（可选，仅记录提示）" };
    private readonly TextBox _cfTunnelToken = new() { Width = 520, PlaceholderText = "Cloudflare Tunnel token（不填跳过）" };
    private readonly TextBox _aiAccount = new() { Width = 520, PlaceholderText = "Cloudflare Account ID（不填跳过）" };
    private readonly TextBox _aiToken = new() { Width = 520, PlaceholderText = "Workers AI API Token（最小权限，只给 Workers AI）" };
    private readonly TextBox _aiModel = new() { Width = 520, Text = "@cf/meta/llama-3.1-8b-instruct" };
    private readonly TextBox _sshKey = new() { Width = 520, PlaceholderText = "ssh-ed25519 AAAA…（不填不开 SSH，默认关闭）" };
    private readonly TextBox _sshUser = new() { Width = 520, PlaceholderText = "SSH 登录的 Linux 用户名，如你装 Debian 时建的用户" };
    private readonly Label _status = new() { Width = 540, Height = 60, AutoSize = false };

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

        void AddLabel(string text, int height = 22, bool bold = false)
        {
            layout.Controls.Add(new Label
            {
                Text = text,
                Width = 540,
                Height = height,
                AutoSize = false,
                Font = bold
                    ? new Font("Microsoft YaHei UI", 11F, FontStyle.Bold)
                    : new Font("Microsoft YaHei UI", 10F),
            });
        }

        AddLabel("远程与 AI 预配置（全部可选，填了才启用）", 26, bold: true);
        AddLabel(
            "生成 jtlt-config.json：Debian 装好后把文件拷到 U 盘插上小主机，\n" +
            "运行 linux/install.sh 会自动应用。启动盘本身是只读镜像，\n" +
            "配置文件请另存（另一只 U 盘或电脑里），不要指望写进启动盘。",
            66);

        AddLabel("1）Tailscale 组网（异地连回家）", 26, bold: true);
        AddLabel(
            "获取：login.tailscale.com 登录 → Settings → Keys →\n" +
            "Generate auth key（建议一次性、带过期）。加入的是你自己的\n" +
            "tailnet，APK 之后可用 Tailscale IP（100.x.x.x）绑定。",
            66);
        layout.Controls.Add(_tsKey);
        layout.Controls.Add(_tsHost);

        AddLabel("2）Cloudflare 域名（Tunnel）", 26, bold: true);
        AddLabel(
            "获取：Cloudflare 后台 → Zero Trust → Networks → Tunnels →\n" +
            "Create tunnel，公共主机名指向 http://localhost:3000，\n" +
            "复制安装命令里的 token 填下面。域名会公开可达，\n" +
            "配对码和令牌别外泄。",
            88);
        layout.Controls.Add(_cfDomain);
        layout.Controls.Add(_cfTunnelToken);

        AddLabel("3）Worker AI（提醒理解增强 + 聊天助手）", 26, bold: true);
        AddLabel(
            "获取：Cloudflare 后台右侧看 Account ID；My Profile →\n" +
            "API Tokens 建最小权限令牌，只给 Account > Workers AI。\n" +
            "也可装好后在 APK 设置里填，这里预填只是省一步。",
            66);
        layout.Controls.Add(_aiAccount);
        layout.Controls.Add(_aiToken);
        layout.Controls.Add(_aiModel);

        AddLabel("4）SSH 远程维护（给维护者/Muse 远程连接）", 26, bold: true);
        AddLabel(
            "⚠ 默认关闭。填了公钥才装 openssh-server 并允许对应私钥\n" +
            "登录——谁持有私钥谁就能登录这台小主机，只填你信任的人\n" +
            "（或你自己）的公钥。关闭：删 authorized_keys 对应行，\n" +
            "或 sudo systemctl disable --now ssh。建议只经 Tailscale 连。",
            88);
        layout.Controls.Add(_sshKey);
        layout.Controls.Add(_sshUser);

        var saveBtn = new Button { Text = "生成 jtlt-config.json…", Width = 220, Height = 38 };
        saveBtn.Click += (_, _) => SaveConfig();
        layout.Controls.Add(saveBtn);
        layout.Controls.Add(_status);
    }

    private void SaveConfig()
    {
        var tsKey = _tsKey.Text.Trim();
        var tsHost = _tsHost.Text.Trim();
        var cfDomain = _cfDomain.Text.Trim();
        var cfToken = _cfTunnelToken.Text.Trim();
        var aiAccount = _aiAccount.Text.Trim();
        var aiToken = _aiToken.Text.Trim();
        var aiModel = _aiModel.Text.Trim();
        var sshKey = _sshKey.Text.Trim();
        var sshUser = _sshUser.Text.Trim();

        string? error = null;
        if (tsKey.Length > 0 && !tsKey.StartsWith("tskey-", StringComparison.Ordinal))
            error = "Tailscale auth key 应以 tskey- 开头，请核对。";
        else if (tsHost.Length > 0 && !tsHost.All(c => char.IsLetterOrDigit(c) || c == '-'))
            error = "Tailscale 名字只能含字母、数字和连字符。";
        else if (cfDomain.Length > 0 && !cfDomain.Contains('.'))
            error = "Cloudflare 域名格式不对，如 home.example.com。";
        else if ((aiAccount.Length > 0) != (aiToken.Length > 0))
            error = "Worker AI 的 Account ID 和 API Token 要一起填，或都留空跳过。";
        else if (sshKey.Length > 0 && !IsValidSshPublicKey(sshKey))
            error = "SSH 公钥格式不对：应为一行，以 ssh-ed25519 / ssh-rsa / ecdsa- 开头。";
        else if (sshKey.Length > 0 && sshUser.Length == 0)
            error = "填了 SSH 公钥还要填登录用户名（装 Debian 时建的普通用户，不要填 root）。";
        else if (sshUser == "root")
            error = "为安全不给 root 开公钥登录，请填普通用户名。";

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

        var cfg = new Dictionary<string, object?>();
        cfg["version"] = 1;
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
                ["model"] = aiModel.Length > 0 ? aiModel : "@cf/meta/llama-3.1-8b-instruct",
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
        if (parts.Length < 2) return false;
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
