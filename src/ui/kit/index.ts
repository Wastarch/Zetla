// N2 · 组件库统一入口：业务侧只从 "@/ui/kit" 导入，不直接引内部文件。
export { Button, type ButtonProps, type ButtonVariant } from "./Button";
export { DialogShell, type DialogShellProps } from "./DialogShell";
export { Panel, type PanelProps } from "./Panel";
export { MenuItem, type MenuItemProps } from "./MenuItem";
export { TreeRow, type TreeRowProps } from "./TreeRow";
export {
  ActivityRail,
  type ActivityRailProps,
  type ActivityRailItem,
} from "./ActivityRail";
