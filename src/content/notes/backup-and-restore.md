---
title: 备份与恢复：mysqldump、物理备份与时间点恢复
section: 运维与调优
order: 46
description: 按恢复目标选择逻辑或物理备份，并演练时间点恢复。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307），备份工具为同版本 `mysqldump 8.4.13`。

前面所有篇章都在讲怎么让数据正确、高效地写入和读取。这一篇讲最后一道防线：数据出事之后怎么找回来。备份不是为了"有备份"，而是为了"能恢复"——选择哪种备份方式，取决于你能接受多大的数据丢失和多长时间的停机。

## 先确定恢复目标

动手备份之前，先回答两个问题：

- **RPO（恢复点目标）**：最多能丢多少数据？"最多丢 5 分钟"和"一行都不能丢"，对应完全不同的方案。
- **RTO（恢复时间目标）**：多久之内必须恢复服务？

再据此选备份类型：

- **逻辑备份**：导出 SQL 语句（CREATE、INSERT），恢复时重新执行。工具是 `mysqldump`、`mysqlpump`。文件小、可读、可跨版本、能只恢复单库单表，但恢复慢。
- **物理备份**：直接复制数据文件。恢复快，适合大数据量，但文件大、通常要停机或锁表、对版本和平台敏感。工具是 `Percona XtraBackup`（8.0 之后 MySQL 官方的 `mysqlbackup` 仅企业版提供）。

有一种朴素做法是直接复制数据目录。它在 MyISAM 时代可行，但 **InnoDB 的表空间不能直接复制**——原稿强调的这一点到 8.4 仍然成立。要在线做 InnoDB 物理备份，用 XtraBackup，不要手动 cp 数据文件。

## mysqldump 逻辑备份

### 备份一个库

最常用的是备份单个库。注意加 `--databases`（`-B`），它会在备份文件里写入 `CREATE DATABASE` 和 `USE`，恢复时不必先手工建库：

```bash
mysqldump -h127.0.0.1 -P3307 -uroot -p --databases notes_bak > notes_bak.sql
```

不加 `--databases` 时，导出文件里只有表和数据的语句。本机实测 8.4.13 对一个 3 行订单表的单库备份，共 61 行，关键内容如下：

<div class="run-result">
<p>运行结果</p>
<pre><code>-- Server version	8.4.13
CREATE DATABASE /*!32312 IF NOT EXISTS*/ `notes_bak` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci */ /*!80016 DEFAULT ENCRYPTION='N' */;
CREATE TABLE `t_order` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int DEFAULT NULL,
  `amount` decimal(10,2) DEFAULT NULL,
  `created_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
INSERT INTO `t_order` VALUES (1,1,10.50,'2026-12-18 22:08:40'),(2,2,20.00,'2026-12-18 22:08:40'),(3,1,99.90,'2026-12-18 22:08:40');
-- Dump completed on 2026-12-18 22:08:40</code></pre>
</div>

备份文件本质是纯文本 SQL，开头设置字符集、时区、关闭外键检查等会话变量，结尾恢复原值；中间是建库、建表、插数据。带 `/*!40100 ... */` 这种注释是 MySQL 的版本条件执行语法，高版本能识别、低版本当注释忽略。

### 备份全部 / 部分库表

```bash
# 整个实例
mysqldump -uroot -p --all-databases > all.sql

# 指定多个库
mysqldump -uroot -p --databases db1 db2 > two_dbs.sql

# 指定库里的若干张表（此时不带 --databases）
mysqldump -uroot -p notes_bak t_order t_user > tables.sql
```

### 只导结构或只导数据

```bash
mysqldump -uroot -p -d notes_bak            # 只要结构：--no-data
mysqldump -uroot -p -t notes_bak            # 只要数据：--no-create-info
mysqldump -uroot -p --routines --events notes_bak   # 连存储过程、函数、事件一起导
```

前两个选项本机实测都生效：加 `-d` 的导出里有 `CREATE TABLE` 没有 `INSERT`，加 `-t` 的相反。默认情况下 `mysqldump` **不导出存储过程和事件**，需要时用 `--routines` 和 `--events` 显式带上；触发器默认导出。

### 一致性备份的关键选项

对 InnoDB 做在线逻辑备份，用这两个选项组合：

```bash
mysqldump -uroot -p --single-transaction --flush-logs --master-data=2 \
  --databases notes_bak > full.sql
```

- `--single-transaction`：在一个可重复读事务里读数据，不锁表就能拿到一致性快照。**这只对 InnoDB 有效**，MyISAM 表仍需 `--lock-tables`。
- `--flush-logs`：备份开始时切换 binlog，让备份之后的变更落在一个全新的 binlog 文件里，便于时间点恢复。
- `--master-data=2`：在备份文件里以注释形式写入备份时刻的 binlog 文件和位点（`=1` 则写可执行语句）。本机 8.4 实测输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>-- CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE='mysql-bin.000005', SOURCE_LOG_POS=158;</code></pre>
</div>

这里有个版本细节：8.4 的输出已经是 `CHANGE REPLICATION SOURCE TO`，而 5.7 时代是 `CHANGE MASTER TO`。做时间点恢复时要按目标版本的语法解读这行注释。这行位点就是"全量备份停在哪个时刻"，后面增量回放从这里开始。

`--opt` 默认开启，是 `--add-drop-table`、`--extended-insert`、`--quick`、`--lock-tables` 等一组选项的速记，让转储和恢复都更快。需要关闭时用 `--skip-opt`。

## 恢复数据

逻辑备份的恢复就是把 SQL 重新执行一遍：

```bash
# 备份里有 CREATE DATABASE，直接导入
mysql -uroot -p < notes_bak.sql

# 备份里没有 CREATE DATABASE，指定目标库
mysql -uroot -p notes_bak < tables.sql
```

本机实测：删掉 `notes_bak` 库后从备份文件恢复，三行数据完整回来：

<div class="run-result">
<p>运行结果</p>
<pre><code>id	user_id	amount	created_at
1	1	10.50	2026-12-18 22:08:40
2	2	20.00	2026-12-18 22:08:40
3	1	99.90	2026-12-18 22:08:40</code></pre>
</div>

从全量备份里只恢复一个库或一个表，可以用 `sed` 从转储文件里截取对应片段（原稿给了具体命令），但更稳妥的做法是**备份时就按库分开**，恢复时直接选对应文件。需要单表恢复时，`mysql` 客户端的 `source` 命令也可以把截取出的建表语句和数据依次导入。

## 时间点恢复（PITR）

这是本篇最重要的一节。场景：我们有昨天凌晨的全量备份，之后又产生了新写入，中午 12:05 有人误删了库。目标是把数据恢复到误删前的 12:04:59。

原理就是把两段时间拼起来：

```
全量备份（含 binlog 位点）
   ↓ 恢复全量
从备份位点开始回放 binlog，直到误操作之前
   ↓
数据回到误删前
```

下面用本机 8.4.13 完整演练一遍。

### 第一步：全量备份并记录位点

```bash
mysqldump -uroot -p --single-transaction --flush-logs --master-data=2 \
  --databases notes_bak > pitr_full.sql
```

备份文件里的位点是 `mysql-bin.000005` 的 `158`。此时表里有 3 行。

### 第二步：备份后继续写入，然后误删

```sql
INSERT INTO notes_bak.t_order(user_id,amount,created_at) VALUES(3,188.00,NOW());
INSERT INTO notes_bak.t_order(user_id,amount,created_at) VALUES(4,288.00,NOW());
DROP DATABASE notes_bak;
```

### 第三步：先恢复全量备份

```bash
mysql -uroot -p < pitr_full.sql
```

此时只剩全量备份里的 3 行，备份后的两条 INSERT 丢了：

<div class="run-result">
<p>运行结果</p>
<pre><code>cnt_after_full
3</code></pre>
</div>

### 第四步：定位 binlog 中的误操作位点

用 `mysqlbinlog` 查看备份之后的 binlog，找出两条 INSERT 和那条 DROP 的位点：

```bash
mysqlbinlog --no-defaults -v mysql-bin.000005 | grep -nE '^# at|INSERT INTO|DROP DATABASE'
```

本机输出的关键位点（箭头注释是为说明加的）：

<div class="run-result">
<p>运行结果</p>
<pre><code># at 158        ← 全量备份的起点
# at 316
# at 380  Table_map: `notes_bak`.`t_order` mapped to number 136
# at 380  Write_rows
### INSERT INTO `notes_bak`.`t_order`     ← 第一条新写入
# at 465
# at 623
# at 687  Write_rows
### INSERT INTO `notes_bak`.`t_order`     ← 第二条新写入
# at 772
# at 849
# at 968  Query ... Xid = 239
DROP DATABASE notes_bak                   ← 误操作，必须跳过
# at 968</code></pre>
</div>

第二条 INSERT 在位点 772 结束，DROP 语句在 849 之后。**回放终点设为 772**，正好停在误删之前。

### 第五步：回放 binlog 到误删前

```bash
mysqlbinlog --no-defaults --start-position=158 --stop-position=772 \
  mysql-bin.000005 | mysql -uroot -p
```

本机验证结果，5 行数据全部找回，DROP 被跳过：

<div class="run-result">
<p>运行结果</p>
<pre><code>id	user_id	amount
1	1	10.50
2	2	20.00
3	1	99.90
4	3	188.00
5	4	288.00</code></pre>
</div>

除了按位点，还可以按时间用 `--start-datetime` / `--stop-datetime`，按 GTID 用 `--include-gtids`。位点精确但需要分析 binlog，时间直观但精度受事务边界影响；能确定 GTID 时优先用 GTID。

这里有个前提容易被忽略：**误删之后要立刻停止对该库的写入**，否则新数据会混进 binlog 让回放变复杂。生产事故中第一步往往是给实例加 `read_only` 或者切走流量，然后才开始恢复。

## 误删数据怎么分类处理

![数据迁移方案分类](/imgs/mysql/backup-and-restore/image-20220718165515965.png)

不同误删对象，恢复难度差别很大。原稿把误删分成四类，这里按 MySQL 的实际手段重新给出应对：

| 误删对象 | 恢复手段 | 关键点 |
|---|---|---|
| `DELETE` 误删行 | 用 binlog 反向生成 `INSERT`；或从备份恢复该表再补回 | 若能定位到具体事务，`mysqlbinlog` 解析出伪 SQL 后反转 |
| `DROP`/`TRUNCATE` 表 | 全量备份 + binlog 做 PITR | `DROP` 是 DDL，无法用 Flashback 直接回滚 |
| `DROP DATABASE` | 全量备份 + binlog 做 PITR | 同上一节演练 |
| `rm` 删掉实例文件 | 高可用集群会选新主；被删节点从备份重建后重新接入 | 依赖 HA 与备份双保险 |

![误删行的处理思路](/imgs/mysql/backup-and-restore/image-20220718165909464.png)

需要说明：原稿这几张图里提到的 "Flashback Query" 是 Oracle 的概念，**MySQL 没有Flashback Query**。MySQL 能做的是解析 ROW 格式的 binlog 生成反向 SQL（把 `DELETE_rows` 转成 `INSERT`），一些第三方工具（如 binlog2sql）封装了这个过程，但这不是内置功能。DROP/TRUNCATE 是 DDL，不写行事件，只能靠备份加 PITR。

![误删库表的处理思路](/imgs/mysql/backup-and-restore/image-20220718170026929.png)

### 怎么预防

![预防误删的配置建议](/imgs/mysql/backup-and-restore/image-20220718170132339.png)

![权限与流程层面的防护](/imgs/mysql/backup-and-restore/image-20220718170215247.png)

把预防落到可执行的配置上：

- **备份定期演练**：没有验证过能恢复的备份等于没有备份，定期做恢复演练；
- **延迟从库**：挂一个延迟若干小时的从库（`SOURCE_DELAY`），误操作后可以从延迟从库抢在错误传导前取回数据；
- **限制 DDL 权限**：应用账号只给 DML 权限，不给 `DROP` / `TRUNCATE`；
- **操作规范**：上线脚本双人复核，高危操作走审批，生产环境禁止在命令行直接敲 `DROP`；
- **跨机房备份**：防的是整个机房或集群被删，本地多副本解决不了这个问题。

## 数据库迁移

迁移与备份是一对概念：备份是为了回到过去，迁移是为了走向另一个环境。原稿把迁移分成物理迁移和逻辑迁移：

- **物理迁移**：拷贝数据文件或用 XtraBackup，快，但要求主版本号相同、通常停机、平台相关；
- **逻辑迁移**：`mysqldump` 导出再导入，适用范围广，可跨版本、可只迁部分数据，慢一些。

跨版本迁移要特别关注字符集。5.7 环境常见 `latin1` 或 `utf8`，8.4 默认是 `utf8mb4` 加 `utf8mb4_0900_ai_ci`。迁移前先统一字符集和排序规则，否则中文可能乱码。用管道可以边导边导，省掉中间文件：

```bash
mysqldump -hhost1 -uroot -p --all-databases | mysql -hhost2 -uroot -p
```

不同数据库产品之间（如 Oracle、SQL Server）的迁移没有通用方案，要逐项处理数据类型、SQL 方言和保留字差异，原稿提到的 MySQL Migration Toolkit 已是历史工具，现在更常用专门的数据集成工具。

## 小结

- 备份先想清楚 RPO 和 RTO，再选逻辑还是物理备份；InnoDB 不能靠直接复制数据目录做备份。
- `mysqldump --single-transaction --master-data=2` 给出 InnoDB 一致性备份和精确的 binlog 位点，是 PITR 的起点。
- 时间点恢复 = 恢复全量备份 + 从备份位点回放 binlog 到误操作之前；回放前先停止业务写入。
- `DROP`/`TRUNCATE` 是 DDL，不能靠行级反向回滚，只能靠备份加 PITR；MySQL 没有 Oracle 那种 Flashback Query。
- 备份要定期演练恢复，配合延迟从库、权限收敛和跨机房备份，才是完整的防护。

下一篇讲账号、角色与认证——控制谁能碰到这些数据，是防护的另一半。
