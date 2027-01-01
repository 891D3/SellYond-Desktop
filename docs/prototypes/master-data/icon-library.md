# SellYond 主数据原型图标参考

- 状态：原型图标已采用；正式前端仍待页面评审确认后实施。
- 图标库：Flaticon UIcons，Rounded Regular（圆角常规线条）。
- 上游来源：<https://www.flaticon.com/icon-fonts-most-downloaded>、<https://www.flaticon.com/uicons/get-started>。
- 原型使用版本：`@flaticon/flaticon-uicons` 3.3.1；Flaticon 官方快速开始页面当前标注 CDN 版本 4.0.0，npm registry 当前发布版本为 3.3.1。若正式开发升级，请先核对新版本的字形名称、字体映射和授权文件，再整体更新，不混用版本。
- 本地原型资产：`assets/uicons/uicons-subset.css`、`assets/uicons/uicons-regular-rounded-J3WOUERV.woff2`；上游许可证副本为 `assets/uicons/LICENSE-Flaticon.txt`。
- 引入方式：静态本地 CSS 和 WOFF2，不用 CDN；减少运行时外部依赖，并确保原型可离线预览。
- 保留上游许可证文件。Flaticon 当前授权摘要允许个人及商业项目使用，但免费使用要求署名；正式商用前需以当前完整条款为准。
- 原型侧栏版本信息下保留可见署名链接：`Uicons by Flaticon` → <https://www.flaticon.com/uicons>。

## 字形映射

| 用途 | UIcons 类名 | 建议大小 |
| --- | --- | ---: |
| 工作台 | `fi-rr-apps` | 14px |
| 主数据管理 | `fi-rr-boxes` | 14px |
| 设置 | `fi-rr-settings` | 14px |
| 组织资料 | `fi-rr-building` | 18px |
| 文档类页面 | `fi-rr-document` | 18px |
| 成员列表 | `fi-rr-users` | 18px |
| 个人入口 | `fi-rr-user` | 16px |
| 角色与权限 | `fi-rr-shield-check` | 18px |
| 下拉与折叠 | `fi-rr-angle-down` | 12–14px |
| 侧栏折叠 | `fi-rr-sidebar` | 15px |
| 移动端菜单 | `fi-rr-menu-burger` | 19px |
| 搜索 | `fi-rr-search` | 16px |
| 表格导入 | `fi-rr-upload` | 20px |
| 分析入口 | `fi-rr-chart-simple` | 18px |
| 时间 | `fi-rr-clock` | 16px |
| 说明提示 | `fi-rr-info` | 16px |
| 成功状态 | `fi-rr-check` | 14px |
| 退出入口 | `fi-rr-exit-alt` | 16px |
| 关闭 | `fi-rr-cross-small` | 16px |
| 前后翻页 | `fi-rr-angle-small-left` / `fi-rr-angle-small-right` | 14px |
| 删除图片 | `fi-rr-trash` | 14px |
| 商品主图选择 | `fi-rr-picture` | 20px |
| 工作台今日订单 | `fi-rr-shopping-cart`（U+FBFC） | 16px |

## 开发约定

1. 优先从此表复用语义图标；新图标先确认 Rounded Regular 字形存在，并补充映射，不直接混入其他视觉风格的图标。
2. 页面内统一使用 `currentColor`，尺寸按用途设置；导航主图标 14px、控件图标 14–16px、按钮内导入图标 20px。图标与文字垂直居中。
3. 图标仅表达含义时设置 `aria-hidden="true"`；纯图标按钮必须另设可访问名称（`aria-label`），不能让图标代替按钮文本或无障碍名称。
4. React 实现可使用同一字体 CSS 类名；正式纳入 `apps/web` 前需把本地子集文件移至正式静态资源目录，并在 package/NOTICE 或产品可见页保留 Flaticon 署名及许可证。
5. 正式前端 CSS 子集还包含工作台使用的业务字形；新增类名需同步更新 CSS 子集和本参考文件。

## 品牌图标

- SellYond 侧栏品牌标识使用用户提供的透明 PNG `docs/prototypes/brand-logo/sellyond-globe-arrow.png`；它属于品牌图形，不纳入 UIcons 字体映射。正式产品使用前可根据品牌资产授权情况提供矢量版本。
- 品牌图标置于 40px 透明底圆形框内，外圈为 1px 黑色细线；PNG 元素盒为 38px，保留源文件透明边距。
- 正式前端接入时复用该 SVG，并保持透明背景和渐变填充。

示例：

```html
<i class="fi-rr-apps nav-icon" aria-hidden="true"></i>
```

```tsx
<button type="button" aria-label="搜索">
  <i className="fi-rr-search" aria-hidden="true" />
</button>
```
