import { useEffect, useState } from "react";
import { fromPrefs } from "../api/butlerApi";

interface FamilyMember {
  id: number;
  name: string;
  role: string;
}

export function FamilyScreen() {
  const api = fromPrefs();
  const [members, setMembers] = useState<FamilyMember[] | null>(null);
  const [myId, setMyId] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!api.isBound) return;
    let active = true;
    api.family().then(({ data, error }) => {
      if (!active) return;
      const arr = data?.family;
      if (!error && data?.ok && arr) {
        setMembers(arr.map((m) => ({ id: m.id, name: m.user, role: m.role })));
        setMyId(data.me ?? 0);
      } else if (!error && data?.error === "unauthorized") {
        setNotice("登录已失效，请去「设置」重新绑定小主机");
      } else {
        setNotice("小主机连不上，家人名单拉不到。检查局域网或远程连接后重进本页。");
      }
    });
    return () => {
      active = false;
    };
  }, [api.isBound, api.baseUrl]);

  const shown: FamilyMember[] = !api.isBound
    ? [
        { id: 0, name: "妈妈（演示）", role: "admin" },
        { id: 0, name: "爸爸（演示）", role: "member" },
        { id: 0, name: "孩子（演示）", role: "member" },
      ]
    : (members ?? []);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-3">
      <div>
        <h1 className="text-[26px] font-bold text-m3-on-surface">家人</h1>
        <p className="mt-1 text-[14px] text-m3-on-surface-variant">
          {api.isBound
            ? "已绑定小主机的家人。不要邀请陌生人加入家庭网络。"
            : "还没绑定小主机，下面是演示数据。去「设置」绑定后显示真名单。"}
        </p>
      </div>

      {api.isBound && members === null && !notice && (
        <p className="text-[14px] text-m3-on-surface-variant">正在拉取家人名单…</p>
      )}

      {notice && <p className="text-[14px] text-m3-error">{notice}</p>}

      <div className="space-y-3 pt-1">
        {shown.map((member, idx) => (
          <div key={`${member.id}-${member.name}-${idx}`} className="flex items-center">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-m3-primary-container text-[20px] font-bold text-m3-on-primary-container">
              {member.name.slice(0, 1)}
            </div>
            <div className="ml-3">
              <div className="text-[17px] font-semibold text-m3-on-surface">
                {member.name}
                {member.id === myId && myId !== 0 ? "（我）" : ""}
              </div>
              <div className="text-[14px] text-m3-on-surface-variant">
                {member.role === "admin" ? "管理员" : "成员"}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
