// MuPDF 裁剪纯逻辑单测：node --experimental-strip-types scripts/mupdf-clip.test.ts
import {
  MAX_SVG_BYTES,
  clipGeometry,
  stripDataText,
  svgDataUrl,
} from "../src/diff/mupdfClip.ts";

let pass = 0;
let fail = 0;
function check(ok: boolean, name: string) {
  if (ok) pass += 1;
  else {
    fail += 1;
    console.error("FAIL:", name);
  }
}

const rect = { page: 1, x: 100, y: 200, width: 80, height: 20 };
const g = clipGeometry(rect, 612, 792, [0, 0, 612, 792]);
check(g !== null, "正常矩形有裁剪几何");
check(g?.width === 86 && g?.height === 26, "默认外扩 3pt");
check(
  !!g && g.matrix.every((v, i) => v === [1, 0, 0, 1, -97, -197][i]),
  "平移矩阵指向裁剪区左上角",
);

const edge = clipGeometry({ page: 1, x: 0, y: 0, width: 10, height: 10 }, 612, 792, [0, 0, 612, 792]);
check(edge?.matrix[4] === -0 && edge?.matrix[5] === -0, "左上边界不越出页面");
const bottom = clipGeometry({ page: 1, x: 600, y: 780, width: 80, height: 80 }, 612, 792, [0, 0, 612, 792]);
check(bottom?.width === 15 && bottom?.height === 15, "右下边界被夹到页面内");

const shifted = clipGeometry(rect, 612, 792, [10, 20, 622, 812]);
check(shifted?.matrix[4] === -107 && shifted?.matrix[5] === -217, "MediaBox 原点偏移被折算");
check(shifted?.width === 86 && shifted?.height === 26, "MediaBox 同尺寸时区域大小不变");

check(clipGeometry({ ...rect, width: 0 }, 612, 792, [0, 0, 612, 792]) === null, "零宽矩形拒绝");
check(clipGeometry({ ...rect, x: NaN }, 612, 792, [0, 0, 612, 792]) === null, "NaN 矩形拒绝");
check(clipGeometry(rect, 0, 792, [0, 0, 612, 792]) === null, "页面尺寸非法拒绝");
check(clipGeometry(rect, 612, 792, [5, 5, 5, 5]) === null, "空 MediaBox 拒绝");

const svg = '<svg data-text="a"><path data-text="&#x17;" d="M0 0"/><text>保留</text></svg>';
check(stripDataText(svg) === '<svg><path d="M0 0"/><text>保留</text></svg>', "剥离所有 data-text 属性");
check(svgDataUrl("<svg>#中文</svg>").includes("%23%E4%B8%AD%E6%96%87"), "dataURL 编码 # 与中文");
check(MAX_SVG_BYTES > 0, "SVG 大小上限已设置");

console.log(`mupdf-clip: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
