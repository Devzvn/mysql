---
title: InnoDB 存储结构：表空间、段、区、页与行格式
section: 存储引擎
order: 19
description: 按层级拆解表空间到行，理解 Compact 与 Dynamic 行格式。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

上一篇从整体架构看了 InnoDB 的内存、磁盘与线程。这篇往下钻一层，把磁盘上的存储结构按"表空间 → 段 → 区 → 页 → 行"的层级逐级拆开，最后落到行格式——它直接决定一页能放多少行，进而影响查询、缓存和 IO 效率。

## 存储层级总览

InnoDB 数据文件的存储结构是自上而下的一棵层级树：

**表空间（Tablespace）→ 段（Segment）→ 区（Extent）→ 页（Page）→ 行（Row）**

![InnoDB 文件存储结构层级](/imgs/mysql/innodb-storage-structure/image-20230303224635968.png)

![InnoDB 表空间、段、区、页示意](/imgs/mysql/innodb-storage-structure/image-20230303224804121.png)

逐层说明：

- **表空间（Tablespace）**：最高层，一个表空间对应一个或多个 `.ibd` 文件，存放表的记录与索引。一个文件包含多个段。
- **段（Segment）**：管理多个区，分为数据段（Leaf node segment）、索引段（Non-leaf node segment）、回滚段（Rollback segment）。一张表至少有两个段（数据段与索引段），每增加一个索引会多两个段。
- **区（Extent）**：固定包含 64 个连续的页，默认页 16KB，所以一个区是 1MB。表空间需要新页时不是一页一页分配，而是一次分配一个区，让相邻页在物理上连续。
- **页（Page）**：InnoDB 管理存储的基本单位，默认 16KB。有多种类型：数据页、Undo 页、系统页、事务数据页、大 BLOB 对象页等。
- **行（Row）**：最底层，包含字段值、事务 ID（Trx id）、滚动指针（Roll pointer）、字段指针等。

### 页的内部结构

无论哪种页，结构都由三部分组成：Page Header（页头）、Page Body（存放行记录）、Page Trailer（页尾）。行记录在页内按行格式组织，页尾有行偏移数组（row offset array）指向各行位置。

![Page 页的内部结构](/imgs/mysql/innodb-storage-structure/image-20230303224804121.png)

页是"基本单位"这句话要记牢：Buffer Pool 以页为单位缓存，磁盘 IO 以页为单位读写，区由 64 个页组成。理解了页，就理解了大半 InnoDB 的性能特征。

## 表空间的几种类型

表空间不是单一概念，InnoDB 有多种类型，各自用途不同：

- **系统表空间**：即 `ibdata1`，默认 12MB 自扩展，存放数据字典、Doublewrite Buffer、Change Buffer、Undo（8.0 前）等。
- **独立表空间（File-Per-Table）**：默认开启（`innodb_file_per_table=ON`），每张表一个 `.ibd`，便于单表管理与回收。
- **通用表空间（General Tablespace）**：用 `CREATE TABLESPACE` 创建，可容纳多张表，可放在数据目录之外。
- **Undo 表空间**：存 Undo 日志，8.0 前默认 `undo_001`、`undo_002`。
- **临时表空间**：会话临时表与全局临时表的回滚段。

本机 8.4.13 的实测，建一个通用表空间并把表放进去：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE TABLESPACE ts_demo ADD DATAFILE 'ts_demo.ibd' ENGINE=InnoDB;
CREATE TABLE t_ts(c1 INT PRIMARY KEY) TABLESPACE ts_demo;
SELECT SPACE,NAME,ROW_FORMAT,FILE_SIZE FROM information_schema.INNODB_TABLESPACES
  WHERE NAME LIKE 'ts_demo';
SPACE	NAME	ROW_FORMAT	FILE_SIZE
27	ts_demo	Any	114688</code></pre>
</div>

注意查询结果里已经**没有 `FILE_FORMAT` 这一列**——这正是下一节要说的关键变化：文件格式（File Format）这个概念在 8.x 已经退出历史舞台。

## 行格式：从 File Format 到 Row Format

原稿花不少篇幅讲 Antelope / Barracuda 两种"文件格式"，以及 `innodb_file_format`、`innodb_large_prefix` 参数。**这套说法在 8.4 上需要整体更新。**

### 历史背景：文件格式

早期 InnoDB 有两种文件格式：

- **Antelope**：最原始的格式，支持 COMPACT 和 REDUNDANT 行格式，5.6 及以前默认。
- **Barracuda**：新格式，支持所有行格式，包括 COMPRESSED 和 DYNAMIC，5.7 起默认。

### 8.4 的修正

**从 MySQL 8.0 起，`innodb_file_format` 和 `innodb_large_prefix` 参数都被移除了**，Antelope/Barracuda 这个二分概念也不再用于配置。文件格式的概念被弱化，用户直接面对的是行格式（ROW_FORMAT）。本机实测确认这两个变量都不存在：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SHOW VARIABLES WHERE Variable_name IN ('innodb_default_row_format','innodb_file_format','innodb_large_prefix');
Variable_name	Value
innodb_default_row_format	dynamic
-- innodb_file_format、innodb_large_prefix 无输出：已移除</code></pre>
</div>

作为对照，5.7.44 里这两个参数仍在：

<div class="run-result">
<p>运行结果 · MySQL 5.7.44</p>
<pre><code>Variable_name	Value
innodb_file_format	Barracuda
innodb_large_prefix	ON</code></pre>
</div>

所以原稿里"通过 `innodb_file_format` 设置格式""5.7 默认 Barracuda"的表述只对 5.7 及更早版本成立，8.4 应改为"通过 `ROW_FORMAT` 指定行格式，默认 DYNAMIC"。

### 四种行格式

InnoDB 支持四种行格式：REDUNDANT、COMPACT、DYNAMIC、COMPRESSED。它们主要在处理长变长列（页外存储）和索引前缀长度上有差别：

![四种行格式特性对比](/imgs/mysql/innodb-storage-structure/image-20230303224955547.png)

- **REDUNDANT**：最老的格式，把变长列的前 768 字节存在页内索引记录中，其余放溢出页。空间效率最低。
- **COMPACT**：比 REDUNDANT 节省约 20% 行空间，代价是某些操作的 CPU 开销增加。
- **DYNAMIC**（8.4 默认）：长变长列完全存到页外，索引记录里只留 20 字节指向溢出页的指针，页内能放更多行。支持最大 3072 字节的索引前缀。
- **COMPRESSED**：在 DYNAMIC 基础上增加表与索引数据压缩。

行格式决定了行的物理存储方式：一页里能塞进更多行，查询和索引查找就更快，缓冲池用得更省，写入更新的 IO 也更少。这也是为什么默认从 COMPACT 演进到 DYNAMIC。

查看与修改行格式：

```sql
-- 查看某表的行格式
SHOW TABLE STATUS LIKE '表名'\G
-- 建表时指定
CREATE TABLE t (id INT PRIMARY KEY, c VARCHAR(100)) ROW_FORMAT=DYNAMIC;
-- 修改（会重建表）
ALTER TABLE t ROW_FORMAT=COMPRESSED;
```

本机实测，默认建的表行格式就是 Dynamic：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SHOW TABLE STATUS FROM part_lab LIKE 't_range'\G
Name: t_range
Engine: InnoDB
Row_format: Dynamic
Create_options: partitioned</code></pre>
</div>

## 页大小与行大小的限制

页默认 16KB，可在初始化时用 `innodb_page_size` 改为 4K/8K/32K/64K（本机 8.4 为 16384）。一页至少要能放下两行，因此单行大小有上限：默认 16KB 页下，单行最大约 8KB（受页内开销影响）。超长的 VARCHAR、BLOB、TEXT 会把超出部分放到溢出页，这正是由 DYNAMIC 行格式的页外存储机制处理的。

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_page_size	16384</code></pre>
</div>

## 小结

- 存储层级：表空间 → 段 → 区（64 页，1MB）→ 页（默认 16KB）→ 行；页是 IO 与缓存的基本单位。
- 表空间有系统、独立、通用、Undo、临时等多种类型；独立表空间默认开启。
- 8.0 起 `innodb_file_format`、`innodb_large_prefix` 被移除，Antelope/Barracuda 的概念退出配置，直接指定 `ROW_FORMAT`。
- 四种行格式 REDUNDANT / COMPACT / DYNAMIC / COMPRESSED，8.4 默认 DYNAMIC，长列页外存储、支持 3072 字节索引前缀。
- 页大小默认 16KB，超长列由溢出页承载。

下一篇把视角从"逻辑结构"切换到"物理文件"，看数据目录里那些 `.ibd`、`#innodb_redo`、`undo_00x`、`#ib_*.dblwr` 文件分别是什么。
