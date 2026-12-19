# MySQL

一份中文 MySQL 笔记，按导引、SQL 基础、数据库对象、存储引擎、索引与查询优化、事务与锁、日志与恢复、复制与高可用、运维与调优九组组织。正文整理自 `D:/study/backend/MySQL`，页面与构建基于 `notes-template`。

## 读法

先读导引拿到版本坐标与整体结构，再顺着 SQL、存储引擎、索引与事务读到复制、备份与调优。组内顺序即建议的阅读顺序。

所有示例以 **MySQL 8.4 LTS**（本机 8.4.13）为基线，与 **MySQL 5.7.44** 的差异单独标注。实测 SQL 均在本机两个本地实例上执行，端口分别是 3307（8.4）与 3308（5.7）。

## 当前进度

- 全站 9 组 49 篇正文已写完，目前全部设为 `published: false`，首页显示为“即将发布”。
- 分组与篇数：导引 3、SQL 基础 9、数据库对象 4、存储引擎 6、索引与查询优化 8、事务与锁 5、日志与恢复 5、复制与高可用 5、运维与调优 4。
- 每篇正文均标注依据的 MySQL 版本（8.4 LTS / 5.7），实测输出单独以运行结果块呈现。

## 结构

```text
src/content/notes/*.md       正文，文件名即网址
public/imgs/mysql/<topic>/   正文配图
src/site.ts                  站名、作者、分组
```

分组名与文章 frontmatter 的 `section` 一一对应；`order` 从 1 连续递增。未写完的篇目设 `published: false`，首页显示为“即将发布”，不会生成正文页。

## 本地预览

需要 Node.js 22.12 或更高版本。

```bash
npm install
npm run dev
```

```bash
npm run build
npm run preview
```

## 发布路径

发布到 `https://devzvn.github.io/mysql/`，工作流会自动加上对应的 `base`。
