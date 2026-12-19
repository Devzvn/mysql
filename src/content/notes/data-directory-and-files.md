---
title: 数据目录与文件：.ibd、Redo、Undo、SDI 与临时文件
section: 存储引擎
order: 20
description: 把数据目录里的每类文件与运行机制对应起来。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13，Windows）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。原稿以 Linux 路径（`/var/lib/mysql`）为例，本篇改用本机 Windows 实测路径，但文件的种类与作用在两平台是一致的——只是路径分隔符不同。

前面几篇讲的 Buffer Pool、表空间、Redo/Undo，最终都要落到磁盘上的具体文件。这篇就从数据目录出发，把每一个文件与它背后的机制一一对应。读懂目录，排障时才能知道该看哪个文件、删哪个文件会出事。

## 数据目录在哪

数据目录由 `datadir` 参数指定。本机 8.4.13 的输出：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13（Windows）</p>
<pre><code>SHOW VARIABLES LIKE 'datadir';
Variable_name	Value
datadir	D:\software\mysql-8.4.13\data\</code></pre>
</div>

Linux 上通常是 `/var/lib/mysql/`。

![查看 datadir](/imgs/mysql/data-directory-and-files/image-20241211232508191.png)

除了数据目录，还有命令目录（`/usr/bin`、`/usr/sbin`，Windows 下是安装目录的 `bin`），放着 `mysqladmin`、`mysqlbinlog`、`mysqldump` 等客户端工具：

![命令目录](/imgs/mysql/data-directory-and-files/image-20241211232617832.png)

以及配置文件目录（Linux 下 `/etc/my.cnf`，Windows 下安装根目录的 `my.ini`）：

![配置文件目录](/imgs/mysql/data-directory-and-files/image-20241211232728286.png)

## 数据目录里都有什么

直接列出本机 8.4.13 的数据目录根：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13 数据目录</p>
<pre><code>#ib_16384_0.dblwr      #ib_16384_1.dblwr
#innodb_redo/          #innodb_temp/
auto.cnf               binlog_demo/
ca-key.pem  ca.pem  client-cert.pem  client-key.pem
DESKTOP-3RM647L.log    DESKTOP-3RM647L.pid    DESKTOP-3RM647L-slow.log
ib_buffer_pool         ibdata1                ibtmp1
mysql/                 mysql.ibd              mysql-bin.000001 ... 000005
mysql-bin.index        mysql_upgrade_history
notes_bak/  part_lab/  eng_lab/               （各业务库目录）
performance_schema/    sys/
private_key.pem  public_key.pem  server-cert.pem  server-key.pem
undo_001               undo_002</code></pre>
</div>

这些文件可以归为几类，下面逐个拆开。

![数据目录结构示意](/imgs/mysql/data-directory-and-files/image-20241211232432474.png)

## 系统库与业务库目录

数据目录下有一批子目录，每个对应一个数据库（少数例外如 `information_schema`，它没有物理目录，因为是内存中的虚拟库）。

<div class="run-result">
<p>运行结果 · SHOW DATABASES</p>
<pre><code>information_schema
mysql
performance_schema
sys
notes_bak
part_lab
eng_lab
...</code></pre>
</div>

四个系统库的作用：

- **mysql**：核心库，存用户账户、权限、存储过程、事件定义、时区等。
- **information_schema**：元数据，描述有哪些库、表、视图、列、索引等。
- **performance_schema**：运行期性能数据，语句执行各阶段耗时、内存使用等。
- **sys**：通过视图把 information_schema 和 performance_schema 组合起来，便于 DBA 监控。

![查看系统数据库](/imgs/mysql/data-directory-and-files/image-20241211232828083.png)

进入某个业务库目录，能看到它下面的表文件。

![业务库对应的数据目录](/imgs/mysql/data-directory-and-files/image-20241211233343371.png)

![库目录下的表文件](/imgs/mysql/data-directory-and-files/image-20241211233507546.png)

## 表文件：从 .frm 到 .ibd / .sdi

表的存储方式在 5.7 与 8.0 之间差别很大，这是原稿重点，也是本机实测能直接验证的部分。

### InnoDB 表

5.7 及更早：一张表对应 `.frm`（表结构）+ `.ibd`（独立表空间的数据与索引）。8.0 起 **`.frm` 被彻底删除**，表结构以 SDI（Serialized Dictionary Information）形式写进 `.ibd`，数据字典元数据统一放进 `mysql.ibd`。

![InnoDB 的 .frm 表结构文件（5.7）](/imgs/mysql/data-directory-and-files/image-20241211234148170.png)

![创建测试表](/imgs/mysql/data-directory-and-files/image-20241211234157109.png)

![独立表空间 .ibd](/imgs/mysql/data-directory-and-files/image-20241211234807386.png)

本机 8.4.13 实测：建一个 MyISAM、一个 CSV、一个 Memory 表，看落盘文件的变化——**每个表都多了一个 `.sdi` 文件**，这正是 8.0 用 SDI 取代 `.frm` 的证据：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13 · eng_lab 目录</p>
<pre><code>t_csv.CSM          t_csv.CSV          t_csv_393.sdi
t_mem_394.sdi
t_myisam.MYD       t_myisam.MYI       t_myisam_395.sdi</code></pre>
</div>

![8.0 用 SDI 取代 .frm](/imgs/mysql/data-directory-and-files/image-20241211235025606.png)

### MyISAM 表

MyISAM 的数据与索引分开存放，三件套：`.MYD`（数据）+ `.MYI`（索引）+ 表结构文件（5.7 是 `.frm`，8.0 是 `.sdi`）。

![MyISAM 的三文件结构](/imgs/mysql/data-directory-and-files/image-20241211235457921.png)

![8.0 下的 MyISAM 文件列表](/imgs/mysql/data-directory-and-files/image-20241211235735343.png)

### 元数据文件 db.opt 的消失

5.7 会在库目录下生成 `db.opt` 保存库的字符集、比较规则。**8.0 起不再有 `db.opt`**，这些信息纳入数据字典。这也是原稿需要按 8.4 修正的一处。

## 系统表空间与独立表空间

`ibdata1` 是系统表空间的物理文件，默认 12MB、自扩展：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_data_file_path	ibdata1:12M:autoextend
innodb_file_per_table	ON</code></pre>
</div>

可以通过 `innodb_data_file_path` 让系统表空间对应多个文件：

```ini
[mysqld]
innodb_data_file_path=data1:512M;data2:512M:autoextend
```

![配置系统表空间数据文件](/imgs/mysql/data-directory-and-files/image-20241211234410053.png)

`innodb_file_per_table=ON`（默认）表示每张 InnoDB 表用自己的 `.ibd`；设为 OFF 则都塞进系统表空间，不利于单表回收空间。

![查看 innodb_file_per_table](/imgs/mysql/data-directory-and-files/image-20241211234602471.png)

## Redo、Undo、双写与临时文件

这几类文件在"日志与恢复"组讲过机制，这里对应到文件名：

- **`#innodb_redo/`**：8.0.30 起 redo 日志的新家，目录里是一组 `#ib_redoN` 文件，容量由 `innodb_redo_log_capacity` 控制（本机 100MB）。旧的 `ib_logfile0/1` 已不再使用。

<div class="run-result">
<p>运行结果 · MySQL 8.4.13 · #innodb_redo/ 目录片段</p>
<pre><code>#ib_redo10_tmp  3,276,800 bytes
#ib_redo11_tmp  3,276,800 bytes
...
#ib_redo23_tmp</code></pre>
</div>

- **`undo_001`、`undo_002`**：Undo 表空间文件。8.0 起 Undo 从 `ibdata1` 彻底分离。
- **`#ib_16384_0.dblwr`、`#ib_16384_1.dblwr`**：Doublewrite Buffer 文件。8.0 起双写缓冲从 `ibdata1` 独立出来。
- **`mysql.ibd`**：8.0 新文件，存放 InnoDB 数据字典。
- **`#innodb_temp/`、`ibtmp1`**：临时表空间，服务启动时重建、关闭时移除。
- **`ib_buffer_pool`**：缓冲池的页号转储文件，用于加速预热。
- **`*.log`、`*.pid`**：错误日志、慢查询日志（本机以主机名命名）、进程 ID 文件。
- **`auto.cnf`、`*.pem`**：server_uuid 与 TLS 证书密钥。
- **`mysql-bin.*`、`mysql-bin.index`**：binlog 文件与索引。

## 一个实用结论

从文件反推机制，是排障的重要思路：

- 看到 `.ibd` 想到独立表空间与行格式；看到 `.sdi` 想到 8.0 的数据字典。
- 看到 `#innodb_redo` 想到崩溃恢复与 `innodb_redo_log_capacity`。
- 看到 `undo_00x` 想到 MVCC 与长事务——长事务会让 Undo 文件膨胀。
- 看到 `#ib_*.dblwr` 想到双写缓冲与部分写保护。

## 小结

- 数据目录由 `datadir` 指定，Linux 多为 `/var/lib/mysql`，本机 Windows 为 `D:\software\mysql-8.4.13\data\`。
- 每个数据库对应一个子目录（`information_schema` 除外）；`mysql`、`information_schema`、`performance_schema`、`sys` 是四个系统库。
- 8.0 起 `.frm` 被取消，表结构以 `.sdi` 存在于 `.ibd` 中，`.frm`/`db.opt` 不再有；MyISAM 仍是 `.MYD` + `.MYI` + `.sdi`。
- Redo（`#innodb_redo/`）、Undo（`undo_00x`）、双写（`#ib_*.dblwr`）、数据字典（`mysql.ibd`）都已从 `ibdata1` 分离。

下一篇聚焦性能核心——Buffer Pool，看页缓存、改进型 LRU 与刷脏命中率诊断。
