# 第三方代码与许可证决策记录

本目录用于登记任何从外部项目复制、移植或大幅改写的代码片段（对应开发文档 18.6 的许可证红线）。

## M0–M5 决策

- 时间：2026-12-18
- 结论：**M0–M5 未复制或移植任何第三方项目源码**，全部代码为本仓库内独立编写。
- 仅通过 npm 引入下列开源依赖（均为标准包管理器依赖，未拷贝源码），其许可证以各自包内 LICENSE 为准：
  - 后端：`fastify`、`@fastify/cookie`、`pg`、`zod`、`uuid`
  - 前端：`react`、`react-dom`、`react-router-dom`、`@tanstack/react-query`
  - 构建/测试：`typescript`、`vite`、`tailwindcss`、`postcss`、`autoprefixer`、`vitest`

## 明确未使用的来源

依据开发文档 18.6：

- 未使用 WhaleLife（AGPL）代码。
- 未使用 SurfCore 新架构代码（非商业许可）。
- 未使用 SnowLuma 或任何 `@snowluma/*` 包。
- 即便未来参考 MIT 许可的旧 SurfCore 零件，也必须在此登记来源、许可与对应文件，并保留原始版权声明。

## 未来登记模板

| 日期 | 来源项目 | 许可证 | 引用/移植文件 | 本仓库对应位置 | 说明 |
|---|---|---|---|---|---|
| — | — | — | — | — | 当前无 |
