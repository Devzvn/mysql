---
title: 搭建一主一从：账号、GTID 与复制线程
section: 复制与高可用
order: 42
description: 按可操作的顺序配置一主一从，并解释 GTID 的作用。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

上一篇把复制拆成了线程、日志和坐标。这一篇把它们落到一条可执行的路径上：两台实例，一个主库负责写，一个从库负责读，数据在两者之间自动同步。先位点复制，再升级到 GTID；每一步都能用状态命令验证。

## 搭建目标与准备

目标是下面这个拓扑：主库接受所有写请求并把变更写进 binlog，从库接收并回放这些变更。

![一主一从拓扑](/imgs/mysql/replication-setup-and-gtid/image-20220329231549800.png)

准备条件很简单，但每一条都必须满足：

- 两台实例网络互通（生产环境要检查防火墙和安全组）；
- 主库开启 binlog（8.0 起默认开启，仍建议显式配置）；
- 两台实例的 `server_id` 不同；
- 主从版本可以不同，但**从库版本不能低于主库**——binlog 事件是向下兼容的，反过来不行。

本机实测的 8.4 实例参数：

<div class="run-result">
<p>运行结果</p>
<pre><code>server_id      = 84
server_uuid    = fdcfdab2-fa21-11f1-ba6e-107c61b6b332
log_bin        = ON
binlog_format  = ROW</code></pre>
</div>

`server_id` 和 `server_uuid` 是两个不同的标识，前者用于复制拓扑内寻址，后者是实例在 GTID 中的身份。

### 克隆环境要先改 UUID

常见的搭法是用一台装好 MySQL 的机器克隆出第二台。这时必须改三样东西：IP、主机名，以及 MySQL 数据目录里的 `auto.cnf`。

`auto.cnf` 里存着 `server_uuid`。克隆出来的两台机器 UUID 相同，从库启动复制时会直接失败：

<div class="run-result">
<p>运行结果</p>
<pre><code>Last_IO_Error: Fatal error: The slave I/O thread stops because master and
slave have equal MySQL server UUIDs; these UUIDs must be different for
replication to work.</code></pre>
</div>

处理方式：删除（或修改）从库的 `auto.cnf`，重启实例，MySQL 会生成一个新的 UUID。不要直接复制主库的数据目录而不改这个文件。

## 主库配置

所有配置都写在 `[mysqld]` 节点下。最小的必选配置只有两项：

```ini
[mysqld]
server-id=84
log-bin=mysql-bin
```

下面这些是生产环境常用的可选项：

```ini
# 0 表示可读写（主库），1 表示只读
read-only=0

# binlog 保留时长（秒）与单文件大小上限
binlog_expire_logs_seconds=6000
max_binlog_size=200M

# 只记录/不记录某些库的变更
binlog-do-db=app_db
binlog-ignore-db=test

# binlog 格式
binlog_format=ROW
```

![主库 server-id 与 log-bin 配置](/imgs/mysql/replication-setup-and-gtid/image-20241211230224115.png)

![主库的 binlog 相关参数](/imgs/mysql/replication-setup-and-gtid/image-20241211230338522.png)

这里有一个 5.7 到 8.4 的版本差异要特别注意：

| 用途 | 8.4 | 5.7 |
|---|---|---|
| 按秒设置 binlog 过期 | `binlog_expire_logs_seconds`（本机 2592000） | 无此变量 |
| 按天设置 binlog 过期 | 已移除 | `expire_logs_days` |
| 认证插件默认值 | `caching_sha2_password` | `mysql_native_password` |

`expire_logs_days` 在 8.0 被 `binlog_expire_logs_seconds` 取代，8.4 中彻底移除。把 5.7 的 my.cnf 原样拿到 8.4 上，会因为未知变量直接启动失败。

还有一个容易忽略的顺序问题：**先搭好复制，再创建业务库表**。复制关系建立时，从库不会自动继承主库的存量数据。如果主库已经跑了很久，要么先做一次全量备份恢复到从库，再用 GTID 位点接上，要么用克隆插件初始化从库。

## 从库配置

从库同样需要 `server-id`，另外可以指定 relay log 的前缀：

```ini
[mysqld]
server-id=85
relay-log=mysql-relay
read-only=1
```

![从库配置片段](/imgs/mysql/replication-setup-and-gtid/image-20241211230505205.png)

`read-only=1` 让普通用户无法在从库写入，避免误操作把从库写脏。有两个细节：

- 具有 `SUPER` 或 `CONNECTION_ADMIN` 权限的用户仍能写入；要连管理员也拦住，用 `super_read_only=1`；
- 复制回放线程不受 `read-only` 影响，否则从库没法应用主库的变更。

如果从库还要级联给下一级从库，需要额外开启 `log-replica-updates=1`（5.7 是 `log-slave-updates`），让回放的变更也写进从库自己的 binlog。本机实测 8.4 的 `log_replica_updates = ON`。

## 创建复制账号

主库上创建一个专用于复制的账号。8.4 中权限名仍然是 `REPLICATION SLAVE`，虽然语句里的 master/slave 术语被移除了：

```sql
CREATE USER 'repl'@'从库IP' IDENTIFIED BY 'StrongPass123!';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'从库IP';
```

这里和原稿最大的差异在认证插件。8.4 的默认插件是 `caching_sha2_password`，而 `mysql_native_password` 默认**禁用**且已弃用。原稿里那句

```sql
ALTER USER 'repl'@'%' IDENTIFIED WITH mysql_native_password BY '123456';
```

在 8.4 上会失败，除非启动时显式加了 `mysql_native_password=ON`。新环境直接用默认的 `caching_sha2_password` 即可，但要满足它的连接要求：使用 TLS 加密连接，或者用 `SOURCE_PUBLIC_KEY_PATH` / `GET_SOURCE_PUBLIC_KEY` 让从库拿到 RSA 公钥完成密码交换。

本机 8.4 的用户插件实测：

<div class="run-result">
<p>运行结果</p>
<pre><code>user              host        plugin
mysql.infoschema  localhost   caching_sha2_password
mysql.session     localhost   caching_sha2_password
mysql.sys         localhost   caching_sha2_password
root              localhost   caching_sha2_password</code></pre>
</div>

从 5.7 升级上来的老账号如果还是 `mysql_native_password`，复制可以继续工作，但规划上应逐步迁移。

## 位点复制：先把通道打通

### 记录主库坐标

在主库执行：

```sql
-- 8.4
SHOW BINARY LOG STATUS;
-- 5.7 / 8.0 早期
SHOW MASTER STATUS;
```

本机 8.4 的实测输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>File             Position  Binlog_Do_DB  Binlog_Ignore_DB  Executed_Gtid_Set
mysql-bin.000003 8661</code></pre>
</div>

记下 `File` 和 `Position`。执行完之后尽量不要在主库做无关写入，否则位点会往前走——当然用 GTID 自动定位就没有这个顾虑。

![查看主库 binlog 状态](/imgs/mysql/replication-setup-and-gtid/image-20241211230747350.png)

### 配置从库连接

8.4 的语句和选项都换了名字：

```sql
-- 8.4
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='192.168.78.121',
  SOURCE_PORT=3306,
  SOURCE_USER='repl',
  SOURCE_PASSWORD='StrongPass123!',
  SOURCE_LOG_FILE='mysql-bin.000003',
  SOURCE_LOG_POS=8661;
```

5.7 的对应写法是 `CHANGE MASTER TO MASTER_HOST=... MASTER_LOG_FILE=... MASTER_LOG_POS=...`。下面这张截图来自 5.7，命令是旧语法，8.4 请按上面的新写法替换：

![在从库配置复制源（5.7 旧语法截图）](/imgs/mysql/replication-setup-and-gtid/image-20241211231200962.png)

然后启动复制：

```sql
-- 8.4
START REPLICA;
-- 5.7
START SLAVE;
```

![启动复制](/imgs/mysql/replication-setup-and-gtid/image-20241211231001596.png)

### 检查复制状态

```sql
-- 8.4
SHOW REPLICA STATUS\G
-- 5.7
SHOW SLAVE STATUS\G
```

![复制状态输出](/imgs/mysql/replication-setup-and-gtid/image-20241211231437722.png)

最需要看的是三个字段：

- `Replica_IO_Running: Yes`：接收线程已连上主库，正在拉日志；
- `Replica_SQL_Running: Yes`：回放线程正在执行 relay log；
- `Seconds_Behind_Source`：从库落后主库多少秒（5.7 叫 `Seconds_Behind_Master`）。

两个 `Yes` 同时成立，通道才算通了。5.7 的输出里字段名还是 `Slave_IO_Running` / `Slave_SQL_Running`，看到时别困惑。

### 常见错误

`Replica_IO_Running: No` 时先看 `Last_IO_Error`，通常是网络、账号密码、防火墙或主库权限这四类问题：

![连接主库失败的报错](/imgs/mysql/replication-setup-and-gtid/image-20220329232958011.png)

![状态中的错误信息](/imgs/mysql/replication-setup-and-gtid/image-20220329233204316.png)

如果修改了复制源的配置却留下旧 relay log，会看到类似"Slave not running"的提示。这时先停复制再清理：

```sql
STOP REPLICA;
RESET REPLICA;             -- 清除 relay log 与复制坐标
-- 然后重新执行 CHANGE REPLICATION SOURCE TO ...
```

![重新配置前的清理](/imgs/mysql/replication-setup-and-gtid/image-20220329233352720.png)

## 升级到 GTID 复制

位点复制能用，但切换主库时要手工对齐坐标，既慢又容易错。GTID 让事务自带全局编号，从库只要报告"我执行过哪些编号"，新主就能续上。

### 开启条件

```ini
[mysqld]
gtid-mode=ON
enforce-gtid-consistency=ON
```

- `gtid_mode=ON`：实例使用 GTID；
- `enforce_gtid_consistency=ON`：禁止那些无法用 GTID 安全记录的语句（例如在同一事务里混用事务表和非事务表）。

本机两版默认都是 `gtid_mode=OFF`、`enforce_gtid_consistency=OFF`，需要显式开启。开启 GTID 通常要重启实例，安排维护窗口。

### 配置自动定位

从库上执行：

```sql
STOP REPLICA;
CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION=1;
START REPLICA;
```

5.7 的对应选项是 `MASTER_AUTO_POSITION=1`。此后从库连接主库时会用 GTID 集合协商起点，不再依赖 `SOURCE_LOG_FILE` / `SOURCE_LOG_POS`。

`SHOW REPLICA STATUS\G` 里的 `Auto_Position: 1` 表示自动定位已启用，`Executed_Gtid_Set` 列出从库已执行的事务集合。主库的 `SHOW BINARY LOG STATUS` 也会输出 `Executed_Gtid_Set`，两边对比一眼就能看出是否追平。

### 从位点到 GTID 的平滑切换

已经在跑的位点复制不用推倒重来，按这个顺序切换即可：

1. 主从都设置 `enforce_gtid_consistency=WARN`，观察一段时间，确认没有违反 GTID 一致性的语句；
2. 主从都改为 `enforce_gtid_consistency=ON`；
3. 主从都设置 `gtid_mode=ON_PERMISSIVE`（兼容开启与未开启的事务）；
4. 等 `Ongoing_anonymous_transaction_count = 0`；
5. 主从都设置 `gtid_mode=ON`；
6. 从库执行 `STOP REPLICA; CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION=1; START REPLICA;`。

每一步都用 `SHOW VARIABLES LIKE 'gtid_mode'` 和状态输出确认，不要一口气改完。

## 验证、停止与重置

主库建库、建表、插数据：

```sql
CREATE DATABASE test_master_slave;
USE test_master_slave;
CREATE TABLE mytbl(id INT, name VARCHAR(16));
INSERT INTO mytbl VALUES(1, 'zhang3');
INSERT INTO mytbl VALUES(2, @@hostname);
```

![主库写入测试数据](/imgs/mysql/replication-setup-and-gtid/image-20241211231525826.png)

从库查询，能看到相同的数据就说明复制正常工作：

```sql
SHOW DATABASES;
USE test_master_slave;
SELECT * FROM mytbl;
```

![从库查询到同步的数据](/imgs/mysql/replication-setup-and-gtid/image-20241211231655683.png)

### 停止与重置

```sql
STOP REPLICA;              -- 停止复制线程
RESET REPLICA;             -- 清除 relay log 与复制坐标
RESET REPLICA ALL;         -- 进一步清除所有复制通道（多源复制场景）
```

8.4 中旧的 `STOP SLAVE` / `RESET SLAVE` 已被移除。主库侧还有一个危险操作：

```sql
RESET BINARY LOGS AND GTIDS;   -- 旧名 RESET MASTER
```

它会删除**所有** binlog 文件并重置 GTID 执行历史，导致从库无法接续。除非明确知道在做什么，否则不要在主库上执行。

## 版本命令对照

| 操作 | 8.4 | 5.7 |
|---|---|---|
| 查看主库状态 | `SHOW BINARY LOG STATUS` | `SHOW MASTER STATUS` |
| 配置复制源 | `CHANGE REPLICATION SOURCE TO SOURCE_*` | `CHANGE MASTER TO MASTER_*` |
| 自动定位 | `SOURCE_AUTO_POSITION=1` | `MASTER_AUTO_POSITION=1` |
| 启停复制 | `START/STOP REPLICA` | `START/STOP SLAVE` |
| 查看状态 | `SHOW REPLICA STATUS\G` | `SHOW SLAVE STATUS\G` |
| 清除复制信息 | `RESET REPLICA [ALL]` | `RESET SLAVE [ALL]` |
| 清空 binlog 与 GTID | `RESET BINARY LOGS AND GTIDS` | `RESET MASTER` |
| 状态字段名 | `Replica_IO_Running`、`Seconds_Behind_Source` | `Slave_IO_Running`、`Seconds_Behind_Master` |
| 级联写 binlog | `log-replica-updates` | `log-slave-updates` |

`REPLICATION SLAVE` 权限名不在改名范围内，授权语句两版一致。

## 小结

- 一主一从的硬性条件是网络互通、主库开 binlog、两边 `server_id` 不同；克隆环境还要改掉相同的 `server_uuid`。
- 8.4 把 master/slave 语句全部换成了 source/replica，旧写法直接报语法错误，但权限名 `REPLICATION SLAVE` 保留。
- 位点复制用文件名加偏移量定位；GTID 用事务编号定位，切换主库时不需要人工对齐。
- 8.4 默认 `caching_sha2_password`，`mysql_native_password` 默认禁用；复制账号要么走 TLS，要么配置 RSA 公钥交换。

通道打通之后，下一个现实问题就是延迟：从库为什么慢、慢在哪、怎么减少。这是第 43 篇的主题。
