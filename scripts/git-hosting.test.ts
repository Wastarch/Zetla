// Git 客户端集成 · H 纯逻辑单测：仓库名校验 / 地址预览 / 默认远程名 / 组织空态四分法 / 可见性 / 设备码格式。
// 运行：node --experimental-strip-types scripts/git-hosting.test.ts
// 只 import 无 @/ 别名、无 store/editor 依赖的纯模块（相对 import 带 .ts 后缀）。
import {
  addressPreview,
  defaultRemoteName,
  formatCountdown,
  formatUserCode,
  ownerHint,
  ownerStateOf,
  providerAppUrl,
  providerLabel,
  remoteNameConflict,
  repoNameError,
  slugifyRepoName,
  visibilityOptions,
} from "../src/modules/git/hostingModel.ts";

let failures = 0;
let total = 0;
function check(cond: boolean, msg: string): void {
  total++;
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

// 仓库名校验
check(repoNameError("") === "请输入仓库名", "空仓库名被拒");
check(repoNameError("test_1") === null, "合法仓库名通过");
check(repoNameError("-bad") !== null, "以 - 开头被拒");
check(repoNameError("a b") !== null, "含空格被拒");
check(repoNameError("a/b") !== null, "含路径分隔符被拒");
check(repoNameError("x".repeat(101)) !== null, "超长被拒");

// slug 化
check(slugifyRepoName("My Repo") === "my-repo", "空格转连字符");
check(slugifyRepoName("  --A__B--  ") === "a__b", "去首尾符号并小写");

// 地址预览
check(
  addressPreview("github", "https://github.com", "Max", "test_1") ===
    "https://github.com/Max/test_1",
  "GitHub 地址预览",
);
check(
  addressPreview("gitlab", "https://gitlab.example.com/", "grp", "demo") ===
    "https://gitlab.example.com/grp/demo",
  "自建 GitLab 地址预览去尾斜杠",
);
check(addressPreview("gitee", null, "u", "") === "https://gitee.com/u/<仓库名>", "空名占位");

// 默认远程名
check(defaultRemoteName([]) === "origin", "空列表用 origin");
check(defaultRemoteName(["origin"]) === "upstream", "origin 占用用 upstream");
check(defaultRemoteName(["origin", "upstream"]) === "origin-2", "两者都占用用 origin-2");
check(defaultRemoteName(["origin", "upstream", "origin-2"]) === "origin-3", "递增不重复");

// 远程名冲突
check(remoteNameConflict("origin", ["origin"]) !== null, "冲突被检出");
check(remoteNameConflict("upstream", ["origin"]) === null, "不冲突为 null");

// 组织空态四分法
check(ownerStateOf(null, null) === "loading", "null 组织=加载中");
check(ownerStateOf([], null) === "empty", "空数组=真的没有组织");
check(ownerStateOf(null, "HTTP 403 Forbidden") === "forbidden", "403=权限不足");
check(ownerStateOf(null, "网络请求失败") === "error", "其他失败=错误");
check(
  ownerStateOf([{ login: "o", name: "O", kind: "org", avatarUrl: "", namespaceId: null }], null) ===
    "ready",
  "有组织=ready",
);

// 空态文案必须区分空与失败
check(ownerHint("empty").includes("未加入"), "空态文案说明未加入组织");
check(ownerHint("error").includes("失败"), "失败文案说明读取失败");
check(ownerHint("forbidden").includes("权限"), "权限文案说明缺权限");

// 可见性
check(visibilityOptions("gitlab").length === 3, "GitLab 三档可见性");
check(visibilityOptions("github").length === 2, "GitHub 两档可见性");

// 设备码 / 倒计时
check(formatUserCode("7K2MQP9X") === "7K2M QP9X", "8 位码按 4-4 分组");
check(formatUserCode("ABCD") === "ABCD", "非 8 位原样返回");
check(formatCountdown(872) === "14:32", "秒转分:秒");
check(formatCountdown(-5) === "0:00", "负数归零");

// 平台标识与直达页
check(providerLabel("gitee") === "Gitee", "平台名");
check(providerAppUrl("github") === "https://github.com/settings/applications/new", "GitHub 建应用页");
check(providerAppUrl("gitee") === "https://gitee.com/oauth/applications/new", "Gitee 建应用页");
check(
  providerAppUrl("gitlab") === "https://gitlab.com/-/profile/applications",
  "GitLab 默认实例建应用页",
);
check(
  providerAppUrl("gitlab", "https://git.example.com/") === "https://git.example.com/-/profile/applications",
  "GitLab 自建实例建应用页（去尾部斜杠）",
);
check(
  providerAppUrl("gitlab", "  ") === "https://gitlab.com/-/profile/applications",
  "GitLab 空实例回退默认",
);

if (failures > 0) {
  console.error(`\n${failures}/${total} 项失败`);
  process.exit(1);
}
console.log(`git-hosting: ${total} 项通过`);
