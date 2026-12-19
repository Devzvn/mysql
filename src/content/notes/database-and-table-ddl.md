---
title: 库与表：CREATE、ALTER、DROP 在做什么
section: SQL 基础
order: 4
description: 从建库建表到变更与删除，理解 DDL 的语义与代价。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307），与 5.7.44 的差异单独标注。从这一篇起进入 SQL 基础组，先把最基础的 DDL 讲扎实：库、表是怎么建出来的，ALTER 到底改了什么，DROP 又删掉了什么。这些语句天天用，但很多人只记住了语法，没搞清它们背后的语义和代价。

## DDL 是什么

DDL（Data Definition Language，数据定义语言）负责定义数据库和表的结构——搭建和保存数据的容器，并规定存储规则。它和 DML（增删改数据）、DQL（查询数据）的分工是：DDL 定义"容器长什么样"，DML 往容器里"放数据"，DQL 把数据"取出来看"。

库与表的层级关系：一个 MySQL 实例里有多个数据库，一个库里有多张表，表里是行和列。本篇先讲库，再讲表。

## 数据库：CREATE / USE / SHOW / ALTER / DROP

### 创建数据库

<div class="run-result">
<p>运行结果</p>
<pre><code>CREATE DATABASE [IF NOT EXISTS] db_name
  [CHARACTER SET charset_name]
  [COLLATE collation_name];</code></pre>
</div>

`IF NOT EXISTS` 让重复执行不报错；`CHARACTER SET` 指定字符集避免乱码；`COLLATE` 指定校对规则（决定字符串怎么比较和排序）。本机 8.4.13 的默认字符集是 `utf8mb4`，默认校对规则 `utf8mb4_0900_ai_ci`（5.7 默认是 `utf8mb4_general_ci`）——这是 8.4 与 5.7 一个容易忽略的差异，影响字符串比较和排序结果。

![CREATE DATABASE 创建数据库](/imgs/mysql/database-and-table-ddl/image-20241116151916729.png)

### 选择与查看

建完库不会自动成为当前库，要用 `USE db_name` 切换。查看有哪些库用 `SHOW DATABASES [LIKE 'pattern']`；忘记当前在哪个库用 `SELECT DATABASE()`；想看建库时的原始声明用 `SHOW CREATE DATABASE db_name`。

![USE 切换数据库](/imgs/mysql/database-and-table-ddl/image-20241116151951856.png)

![SHOW DATABASES 查看数据库列表](/imgs/mysql/database-and-table-ddl/image-20241116152046444.png)

![SELECT DATABASE 查看当前数据库](/imgs/mysql/database-and-table-ddl/image-20241116152451782.png)

本机 8.4 的 `SHOW CREATE DATABASE` 输出值得看一眼：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SHOW CREATE DATABASE sqlbasic\G
*************************** 1. row ***************************
       Database: sqlbasic
Create Database: CREATE DATABASE `sqlbasic` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci */ /*!80016 DEFAULT ENCRYPTION='N' */</code></pre>
</div>

末尾的 `/*!80016 DEFAULT ENCRYPTION='N' */` 是 8.0.16+ 才有的注释语法（版本号注释），表示库级加密关闭。这种 `/*!版本号 ... */` 写法是 MySQL 兼容旧版本的手段：低版本会把它当注释忽略。

![SHOW CREATE DATABASE 查看定义](/imgs/mysql/database-and-table-ddl/image-20241116152339018.png)

### 修改与删除

`ALTER DATABASE db_name CHARACTER SET ... COLLATE ...` 只能改字符集和校对规则，改不了库名。原稿说这些特性存在 `db.opt` 文件里——那是 5.7 的做法，**8.0 起取消了 `db.opt`，库级元数据进了数据字典**，第 20 篇讲过这个变化。

![ALTER DATABASE 修改字符集](/imgs/mysql/database-and-table-ddl/image-20241116152839321.png)

`DROP DATABASE [IF EXISTS] db_name` 删除库及其中所有表，`IF EXISTS` 防止库不存在时报错。这是不可逆操作——8.4 没有回收站，删之前先备份（第 46 篇）。`information_schema` 和 `mysql` 两个系统库不能删，否则实例无法工作。

![DROP DATABASE 删除数据库](/imgs/mysql/database-and-table-ddl/image-20241116155309274.png)

## 数据表：CREATE / SHOW / DESCRIBE

### 创建表

<div class="run-result">
<p>运行结果</p>
<pre><code>CREATE [TEMPORARY] TABLE [IF NOT EXISTS] tbl_name (
    列名 数据类型 [约束],
    ...,
    [PRIMARY KEY (...)],
    [FOREIGN KEY (...) REFERENCES 父表(...)],
    [INDEX 索引名 (...)]
) [ENGINE=存储引擎] [DEFAULT CHARSET=字符集] [COLLATE=排序规则];</code></pre>
</div>

`TEMPORARY` 建临时表，会话结束自动消失；`ENGINE` 指定存储引擎，8.4 默认 InnoDB。建表的过程同时是在实施完整性约束（实体、引用、域完整性）。

本机实测建一张员工表：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; CREATE TABLE t_emp(id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20),
    -&gt; salary DECIMAL(10,2), dept VARCHAR(20));
mysql&gt; SHOW CREATE DATABASE sqlbasic\G  -- 默认 utf8mb4 / utf8mb4_0900_ai_ci / InnoDB

mysql&gt; DESC t_emp;
+-------+--------------+------+-----+---------+----------------+
| Field | Type         | Null | Key | Default | Extra          |
+-------+--------------+------+-----+---------+----------------+
| id    | int          | NO   | PRI | NULL    | auto_increment |
| name  | varchar(20)  | YES  |     | NULL    |                |
| salary| decimal(10,2)| YES  |     | NULL    |                |
| dept  | varchar(20)  | YES  |     | NULL    |                |
+-------+--------------+------+-----+---------+----------------+</code></pre>
</div>

![CREATE TABLE 创建数据表](/imgs/mysql/database-and-table-ddl/image-20241116161905878.png)

注意 DESC 里 `id` 的类型显示为 `int` 而不是 5.7 的 `int(11)`——8.0.17 起整数类型的显示宽度被废弃，不再显示。这正是下一篇数据类型要展开的变化。

### 查看表与表结构

`SHOW TABLES [LIKE 'pattern']` 列出当前库的表，支持 `%` 通配；`DESCRIBE tbl`（或 `DESC`）以表格形式展示列信息：Field 列名、Type 类型、Null 是否可空、Key 索引情况（PRI 主键、UNI 唯一、MUL 普通/复合索引首列）、Default 默认值、Extra 附加信息（如 auto_increment）。

![SHOW TABLES 查看表](/imgs/mysql/database-and-table-ddl/image-20241116162022772.png)

![DESCRIBE 查看表结构](/imgs/mysql/database-and-table-ddl/image-20241116162949641.png)

`SHOW CREATE TABLE tbl` 以 SQL 语句形式展示更完整的信息——包括存储引擎、字符集和索引定义，比 DESC 丰富。加 `\G` 让宽行竖排显示（`\G` 后不要加分号）。

![SHOW CREATE TABLE 查看建表语句](/imgs/mysql/database-and-table-ddl/image-20241116163339291.png)

## ALTER TABLE：改结构

ALTER 是 DDL 里最需要小心的一类。它支持改列类型、改列名、删列、加列，还支持改表名、加索引、改引擎。原稿覆盖了四种高频操作：

- **改类型**：`ALTER TABLE tbl MODIFY 列名 新类型`——把某列转成另一种类型；
- **改列名**：`ALTER TABLE tbl CHANGE 旧名 新名 新类型`——注意 CHANGE 必须带上新类型，即使不改类型也要重复写一遍原类型；
- **删列**：`ALTER TABLE tbl DROP 列名`；
- **加列**：`ALTER TABLE tbl ADD 列名 类型 [约束] [FIRST | AFTER 已有列]`——默认加在末尾，`FIRST` 加在最前，`AFTER` 加在指定列后。

![ALTER MODIFY 修改字段类型](/imgs/mysql/database-and-table-ddl/image-20241116163516376.png)

![ALTER CHANGE 修改字段名](/imgs/mysql/database-and-table-ddl/image-20241116163641182.png)

![ALTER DROP 删除字段](/imgs/mysql/database-and-table-ddl/image-20241116163812493.png)

![ALTER ADD 末尾添加字段](/imgs/mysql/database-and-table-ddl/image-20241116164039167.png)

![ALTER ADD FIRST 开头添加字段](/imgs/mysql/database-and-table-ddl/image-20241116164140781.png)

![ALTER ADD AFTER 中间添加字段](/imgs/mysql/database-and-table-ddl/image-20241116164250529.png)

原稿有一句提醒很实在：**表里有数据时不要轻易改列类型**。不同类型在机器里的存储和长度不同，强转可能截断或改变已有数据。改之前先备份、先在测试库验证。

### ALTER 的代价：元数据锁与重建

语法之外，更重要的是代价。ALTER 分两类：

- **只改元数据**（如改列名、加列尾部的某些情况）：8.0 引入的 INSTANT ADD COLUMN 可以瞬间完成，只改数据字典不碰行数据；
- **需要重建表**（如改列类型、加索引、调整列顺序）：MySQL 会建临时表、拷贝全部行、再切换名字，大表上可能锁很久。

所有 ALTER 都要拿 **MDL（元数据锁）**，会话长时间占着 MDL 会阻塞后续对这个表的操作。生产环境改大表，要么用 `ALGORITHM=INPLACE/INSTANT` 明确算法，要么用 Online DDL 工具（如 gh-ost、pt-online-schema-change）。这是运维层面的话题，第 48 篇会再提到。

## DROP TABLE

`DROP TABLE [IF EXISTS] tbl1 [, tbl2, ...]` 可以同时删多张表，表结构和所有数据一起消失，`IF EXISTS` 避免表不存在时报错。DROP 是不可逆的——数据文件和表定义都被删除，删之前先备份。注意：**表被删时，用户在这张表上的权限不会自动删除**（权限记录还在，只是指向的表没了）。

![DROP TABLE 删除数据表](/imgs/mysql/database-and-table-ddl/image-20241116164503626.png)

## DROP / TRUNCATE / DELETE 分工

三种"删除"经常混，先在这里点明，第 8 篇 DML 会详细对比：

| 语句 | 删什么 | 类型 | 可回滚 | 自增计数器 |
|---|---|---|---|---|
| `DROP TABLE` | 表结构 + 全部数据 | DDL | 否 | 表都没了 |
| `TRUNCATE TABLE` | 全部数据（保留结构） | DDL | 否 | 重置为 1 |
| `DELETE FROM` | 按条件删行 | DML | 是 | 不重置 |

## 小结

DDL 定义结构，看似只是几条语法，背后牵涉字符集、存储引擎、元数据锁和表重建。记住三个要点：

1. **建库建表显式指定字符集**：8.4 默认 `utf8mb4` / `utf8mb4_0900_ai_ci`，5.7 的排序规则不同，跨版本迁移时要留意；
2. **ALTER 有代价**：能 INSTANT 就别 INPLACE，能 INPLACE 就别 COPY，大表变更要评估 MDL 和锁时间；
3. **DROP 不可逆**：删之前先备份。

下一篇讲数据类型——建表时每一列该选什么类型、不同选择的存储代价和可靠性差异，以及 8.4 里那些被废弃的老写法。
