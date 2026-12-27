# ADR 0024：采用 COSS UI 组件源码注册表

- 状态：Accepted
- 日期：2026-11-23
- Supersedes: [ADR 0023](./0023-ui-component-and-visual-standard.md)
- 相关规范：[SellYond UI 设计标准 v1.0](../system-framework/ui-design-standard-v1.0.md)、[ADR 0010](./0010-initial-application-stack.md)
- 视觉体系后续决策：[ADR 0025](./0025-coss-default-visual-system.md)取代本 ADR 的自定义黑白主题映射要求；组件源码注册表和依赖决策继续有效

## 背景与问题

用户决定将 COSS UI 从研究参考升级为 Web 界面的组件实现标准。需要明确依赖安装方式、组件来源、视觉令牌及其与既有 React/Vite 和中性品牌方向的关系。

## 考虑过的选项

1. 使用 COSS 官方 shadcn registry 将组件源码和必要依赖纳入仓库。
2. 只使用 COSS 视觉规范，继续维护自有组件。
3. 使用第三方非官方封装包，并通过运行时依赖统一渲染。

## 决策

采用选项 1。COSS UI 的官方安装方式是通过 shadcn CLI 从 `@coss` registry 生成可审阅、可维护的组件源码；不是在业务代码中导入一个统一的 `@coss/ui` 运行时包。组件注册表地址保存在 [components.json](../../apps/web/components.json)，组件源码位于 `apps/web/src/components/ui/`。

Web 基础依赖采用 COSS 所需的 Tailwind CSS v4、Vite 插件和 Base UI，并保留 React/Vite 技术基线。首批迁移覆盖按钮、字段、输入框、多行文本、选择器、表格、标签页、卡片、徽标、提示、开关、进度、头像与侧栏菜单。通用控件必须来自 COSS 源码组件；SellYond 可将它们组合为业务表单、页面区块、导航和数据视图，并保留授权、数据状态和工作流逻辑在应用层。

此前决定为 SellYond 使用自定义黑白中性色语义；该主题映射现由 ADR 0025 取代。组件源码注册表和依赖决策继续有效。图标仍按项目约定使用 Flaticon UIcons Rounded Regular；COSS 源码中未使用的可选组件不自动引入业务页面。

## 影响与代价

- COSS 组件源码随应用共同版本管理，升级时通过官方 registry 重新生成候选 diff，再审查变更；不依赖不透明的二次封装。
- 组件能力更完整，但依赖、CSS 和构建体积增加；页面应只导入实际使用的组件，并持续观察生产构建产物。
- 业务专属布局仍由应用组合 COSS 原语，不应复制一套与之竞争的通用按钮、字段或表格实现。
- 生产页面不因采用 COSS 而改变 API、权限、租户隔离或持久化规则。

## 安全、无障碍与迁移影响

- COSS 依赖由锁文件固定解析版本；升级前检查上游变更、许可证和供应链策略。
- 继续检查键盘焦点、标签关联、禁用/错误状态、窄屏滚动和弹层焦点管理，组件使用本身不等于无障碍验收。
- 用户输入、权限判断与服务端校验保持原有路径；组件不得把展示状态当作授权边界。

## 验证

- 使用官方 COSS UI [Get Started](https://coss.com/ui/docs/get-started) 的 `@coss/style` 初始化方式配置 Tailwind v4、组件注册表和源码目录。
- `pnpm --filter @sellyond/web build` 通过。
- 使用合成 API 响应检查工作台、组织资料、成员、角色与权限、个人设置在 1440×1000 和 390×844 视口的渲染；所有截图路径无前端异常，窄屏页面宽度不超过视口。
- 设计来源：[COSS UI](https://coss.com/ui)、[Styling](https://coss.com/ui/docs/styling)。
- 本次未运行 E2E、真实 API 持久化、读屏和完整键盘审查；上述浏览器检查只证明这五个页面的合成数据渲染。
