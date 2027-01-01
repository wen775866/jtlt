import { useState } from "react";
import { Bot, MessageSquare, Settings, Users } from "lucide-react";
import { ChatScreen } from "./components/ChatScreen";
import { FamilyScreen } from "./components/FamilyScreen";
import { ButlerScreen } from "./components/ButlerScreen";
import { SettingsScreen } from "./components/SettingsScreen";

const TABS = [
  { id: 0, label: "聊天", icon: MessageSquare },
  { id: 1, label: "家人", icon: Users },
  { id: 2, label: "AI管家", icon: Bot },
  { id: 3, label: "设置", icon: Settings },
] as const;

export function App() {
  const [selected, setSelected] = useState<number>(0);

  return (
    <div className="flex h-screen w-full justify-center bg-m3-surface-container-high">
      <div className="flex h-full w-full max-w-md flex-col bg-m3-surface shadow-sm">
        <main className="min-h-0 flex-1 overflow-hidden">
          {selected === 0 && <ChatScreen />}
          {selected === 1 && <FamilyScreen />}
          {selected === 2 && <ButlerScreen />}
          {selected === 3 && <SettingsScreen />}
        </main>

        <nav
          aria-label="底部导航"
          className="flex h-20 shrink-0 items-center justify-around bg-m3-surface-container border-t border-m3-outline-variant/40 px-2"
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const active = selected === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSelected(tab.id)}
                className="flex flex-1 flex-col items-center justify-center gap-1 py-1"
              >
                <span
                  className={`flex h-8 w-16 items-center justify-center rounded-full transition-colors ${
                    active ? "bg-m3-secondary-container text-m3-on-primary-container" : "text-m3-on-surface-variant"
                  }`}
                >
                  <Icon className="h-5 w-5" />
                </span>
                <span
                  className={`text-[12px] ${
                    active ? "font-semibold text-m3-on-surface" : "font-medium text-m3-on-surface-variant"
                  }`}
                >
                  {tab.label}
                </span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
}

export default App;
