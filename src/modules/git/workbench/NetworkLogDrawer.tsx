// Git 工作台 · V3：远程页底部网络日志抽屉（实时跟随网络操作输出，可折叠、记忆开合）。
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/ui/Icon";
import { useNetStore } from "./netStore";

const OPEN_KEY = "zetla.git.netlog.open";

function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

export default function NetworkLogDrawer() {
  const lines = useNetStore((s) => s.lines);
  const busy = useNetStore((s) => s.busy);
  const label = useNetStore((s) => s.label);
  const error = useNetStore((s) => s.error);
  const lastResult = useNetStore((s) => s.lastResult);
  const clear = useNetStore((s) => s.clear);
  const [open, setOpen] = useState(readOpen);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, open ? "1" : "0");
    } catch {
      // 隐私模式：仅本次会话生效
    }
  }, [open]);

  useEffect(() => {
    const el = bodyRef.current;
    if (open && el) el.scrollTop = el.scrollHeight;
  }, [lines, open, busy]);

  const summary = busy
    ? `${label ?? "网络操作"}进行中…`
    : lines.length > 0
      ? `最近 ${lines.length} 行 · ${lastResult === "err" ? "失败" : "成功"}`
      : "尚无网络操作记录";

  return (
    <section className={`gw-log-drawer${open ? " open" : ""}`} aria-label="网络日志">
      <button
        type="button"
        className="gw-log-head"
        aria-expanded={open}
        title={open ? "收起网络日志" : "展开网络日志"}
        onClick={() => setOpen((v) => !v)}
      >
        {busy ? <span className="gw-spinner" /> : <Icon name="terminal" size={12} />}
        <span className="gw-log-title">网络日志</span>
        <span className={`gw-log-summary${error ? " err" : ""}`}>{summary}</span>
        {busy && <span className="gw-log-live">实时</span>}
        <Icon name={open ? "chev-down" : "chev-up"} size={12} />
      </button>
      {open && (
        <>
          {lines.length > 0 && !busy && (
            <button type="button" className="gw-link gw-log-clear" onClick={clear}>
              清空
            </button>
          )}
          <div className="gw-log-body" ref={bodyRef}>
            {lines.length === 0 ? (
              <div className="gw-log-empty">
                执行 Fetch / Pull / Push 后，这里实时显示 git 的输出。
              </div>
            ) : (
              lines.map((line, i) => (
                <div key={`${i}-${line}`} className="gw-log-line">
                  {line}
                </div>
              ))
            )}
          </div>
        </>
      )}
    </section>
  );
}
