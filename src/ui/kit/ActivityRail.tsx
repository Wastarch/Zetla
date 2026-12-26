// N6.1a · kit：ActivityRail —— 竖排图标活动栏原语。
// 统一入口：内置视图、模块动态视图等所有图标来源都归一为 ActivityRailItem[]，
// 新增图标只需往数组追加一项，无需改组件或样式。
// 输出 .activity / .activity-btn / .activity-gap 既有类名，zetla 视觉零变化；
// 光影走 --shadow-raised / --shadow-inset / --shadow-focus，软材质主题零代码生效。
import type { ReactNode } from "react";
import { Icon } from "@/ui/Icon";
import "./activityRail.css";

export interface ActivityRailItem {
  /** 唯一标识（业务侧通常为 sidebar view id） */
  id: string;
  /** SVG sprite 符号名（不含 i- 前缀） */
  icon: string;
  /** 可读名称，进入 title 与 aria-label */
  label: string;
  /** 快捷键提示，拼成「（Ctrl+B 1）」 */
  hint?: string;
  /** 覆盖自动生成的 title（如追加「· 点击折叠」） */
  title?: string;
  /** 选中态：输出 .active + aria-pressed=true */
  active?: boolean;
  onSelect?: () => void;
}

export interface ActivityRailProps {
  items: ActivityRailItem[];
  /** 底部固定项（如折叠侧栏），与 items 之间自动撑开间距 */
  footerItems?: ActivityRailItem[];
  /** 顶部图标位（如品牌 logo）；不传则保持原视觉 */
  logo?: ReactNode;
  className?: string;
  label?: string;
}

function RailButton({ it }: { it: ActivityRailItem }) {
  const title = it.title ?? [it.label, it.hint ? `（${it.hint}）` : ""].join("");
  return (
    <button
      type="button"
      className={it.active ? "activity-btn active" : "activity-btn"}
      title={title}
      aria-label={it.label}
      aria-pressed={it.active === undefined ? undefined : !!it.active}
      onClick={it.onSelect}
    >
      <Icon name={it.icon} />
    </button>
  );
}

export function ActivityRail({
  items,
  footerItems = [],
  logo,
  className,
  label = "侧栏视图",
}: ActivityRailProps) {
  return (
    <nav
      className={["activity", className].filter(Boolean).join(" ")}
      aria-label={label}
    >
      {logo && <div className="activity-logo">{logo}</div>}
      {items.map((it) => (
        <RailButton key={it.id} it={it} />
      ))}
      <div className="activity-gap" />
      {footerItems.map((it) => <RailButton key={it.id} it={it} />)}
    </nav>
  );
}

export default ActivityRail;
