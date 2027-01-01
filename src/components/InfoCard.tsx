import type { ReactNode } from "react";

interface InfoCardProps {
  title: string;
  body: string;
  action?: string | null;
  onAction?: () => void;
  children?: ReactNode;
}

export function InfoCard({ title, body, action, onAction, children }: InfoCardProps) {
  return (
    <div className="w-full rounded-xl bg-m3-surface-container-low p-4 shadow-sm border border-m3-outline-variant/40">
      <div className="text-[18px] font-semibold text-m3-on-surface">{title}</div>
      <div className="mt-1.5 whitespace-pre-line text-[14px] leading-relaxed text-m3-on-surface">
        {body}
      </div>
      {action && (
        <div className="mt-3">
          <button
            type="button"
            onClick={onAction}
            className="rounded-full bg-m3-primary px-5 py-2 text-sm font-medium text-m3-on-primary hover:opacity-90 transition-opacity"
          >
            {action}
          </button>
        </div>
      )}
      {children}
    </div>
  );
}
