// Git 客户端集成 · G0：模块声明（M1-8 协议：活动栏图标/视图菜单/设置页开关自动接入）。
// 默认关闭；requires project 保证只在项目域可用。Rust 侧未装 git 时视图内降级引导，不弹错误。
import { lazy } from "react";
import { moduleRegistry } from "@/core/moduleRegistry";

export function registerGitModule(): void {
  if (moduleRegistry.get("git")) return;
  moduleRegistry.register({
    id: "git",
    name: "源代码管理",
    version: "0.1.0",
    description: "工作区变更、暂存与提交、分支与提交历史（需本机安装 Git）",
    requires: ["project"],
    defaultEnabled: false,
    view: { id: "git", icon: "branch", label: "源代码管理", order: 4 },
    component: lazy(() => import("./GitSCMView")),
  });
}
