---
title: 内置函数速查表
section: SQL 基础
order: 12
description: 按字符串、数值、日期与 JSON 分类整理常用函数。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）。这是 SQL 基础组的最后一篇，也是整套专栏最后一篇"语法速查"性质的文章。内置函数太多，逐个背没必要——按类别整理成表，用时能查到、知道坑在哪就行。文中标出 8.0/8.4 相对 5.7 移除或变化的函数，避免照着老资料写出跑不通的 SQL。

## 数值函数

常用：

| 函数 | 作用 |
|---|---|
| `ABS(x)` | 绝对值，非数字返回 0 |
| `SIGN(x)` | 符号：1/-1/0/NULL |
| `PI()` | 圆周率 |
| `CEIL(x)` / `CEILING(x)` | 向上取整（≥x 的最小整数） |
| `FLOOR(x)` | 向下取整（≤x 的最大整数） |
| `ROUND(x)` / `ROUND(x,y)` | 四舍五入，可指定小数位 |
| `TRUNCATE(x,y)` | 截断到 y 位小数（不四舍五入） |
| `MOD(x,y)` | 取余 |
| `RAND()` / `RAND(x)` | 随机数，带种子则结果可复现 |
| `LEAST(...)` / `GREATEST(...)` | 一组值的最小/最大，含 NULL 返回 NULL |
| `SQRT(x)` | 平方根，负数返回 NULL |

![数值函数实测](/imgs/mysql/builtin-functions-reference/image-20241214164142171.png)

角度与弧度：`RADIANS(x)` 角度转弧度、`DEGREES(x)` 弧度转角度。

![角度弧度互换](/imgs/mysql/builtin-functions-reference/image-20241214154401266.png)

三角函数：`SIN/COS/TAN`、`ASIN/ACOS/ATAN`、`ATAN2(m,n)`、`COT`，参数都是弧度。

![三角函数](/imgs/mysql/builtin-functions-reference/image-20241214155020234.png)

指数与对数：`POW(x,y)`/`POWER(x,y)`、`EXP(x)`、`LN(x)`/`LOG(x)`、`LOG10(x)`、`LOG2(x)`，x≤0 时对数为 NULL。

![指数对数](/imgs/mysql/builtin-functions-reference/image-20241214155217396.png)

进制转换：`BIN(x)`、`HEX(x)`、`OCT(x)`、`CONV(x,from,to)`。

![进制转换](/imgs/mysql/builtin-functions-reference/image-20241214155353301.png)

## 字符串函数

| 函数 | 作用 |
|---|---|
| `ASCII(s)` | 首字符 ASCII 码 |
| `CHAR_LENGTH(s)` | 字符数 |
| `LENGTH(s)` | 字节数（与字符集有关） |
| `CONCAT(s1,s2,...)` | 拼接，任一参数为 NULL 返回 NULL |
| `CONCAT_WS(sep,s1,...)` | 带分隔符拼接 |
| `INSERT(str,idx,len,repl)` | 从 idx 起 len 长度替换为 repl |
| `REPLACE(str,a,b)` | 把 str 中所有 a 换成 b |
| `UPPER/UCASE(s)`、`LOWER/LCASE(s)` | 大小写转换 |
| `LEFT(str,n)` / `RIGHT(str,n)` | 取左/右 n 个字符 |
| `LPAD(str,len,pad)` / `RPAD(...)` | 左/右填充到 len 长 |
| `LTRIM/RTRIM/TRIM(s)` | 去空格，TRIM 可去指定字符 |
| `REPEAT(str,n)` / `SPACE(n)` | 重复 / n 个空格 |
| `STRCMP(s1,s2)` | 比较 ASCII 大小 |
| `SUBSTR(s,idx,len)` | 取子串（SUBSTRING/MID 同义） |
| `LOCATE(sub,str)` | 子串首次位置（POSITION/INSTR 类似） |
| `ELT(n,s1,...)` / `FIELD(s,s1,...)` | 按序号取值 / 返回值的位置 |
| `FIND_IN_SET(s1,s2)` | 在逗号分隔串中的位置 |
| `REVERSE(s)` | 反转 |
| `NULLIF(v1,v2)` | 相等返回 NULL，否则返回 v1 |

**字符串位置从 1 开始**，这是和编程里数组下标从 0 开始最大的不同。

CHAR_LENGTH 和 LENGTH 的区别在 utf8mb4 下很明显，本机实测：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT CHAR_LENGTH('Hello'), LENGTH('你好');
+----------------------+---------------+
| CHAR_LENGTH('Hello') | LENGTH('你好') |
+----------------------+---------------+
|                    5 |             6 |   ← utf8mb4 下每个汉字 3 字节
+----------------------+---------------+

mysql&gt; SELECT CONCAT('Hello',',','dawn'), CONCAT_WS('-','a','b','c');
+-----------------------+--------------------------+
| CONCAT('Hello',',','dawn') | CONCAT_WS('-','a','b','c') |
+-----------------------+--------------------------+
| Hello,dawn            | a-b-c                    |
+-----------------------+--------------------------+</code></pre>
</div>

![字符串函数实测](/imgs/mysql/builtin-functions-reference/image-20241214160656012.png)

## 日期与时间函数

### 获取当前时间

`CURDATE()/CURRENT_DATE()` 当前日期，`CURTIME()/CURRENT_TIME()` 当前时间，`NOW()/SYSDATE()/CURRENT_TIMESTAMP()/LOCALTIME()/LOCALTIMESTAMP()` 当前日期时间，`UTC_DATE()/UTC_TIME()` UTC 时间。

![获取日期时间](/imgs/mysql/builtin-functions-reference/image-20241214160807390.png)

### 时间戳转换

`UNIX_TIMESTAMP()` 取当前时间戳，`UNIX_TIMESTAMP(date)` 日期转时间戳，`FROM_UNIXTIME(ts)` 时间戳转日期。

![时间戳转换](/imgs/mysql/builtin-functions-reference/image-20241214154242355.png)

### 提取日期部分

`YEAR/MONTH/DAY(date)`、`HOUR/MINUTE/SECOND(time)`、`MONTHNAME`、`DAYNAME`、`WEEKDAY`（周一=0）、`QUARTER`、`WEEK/WEEKOFYEAR`、`DAYOFYEAR`、`DAYOFMONTH`、`DAYOFWEEK`（周日=1）。注意 WEEKDAY 和 DAYOFWEEK 的周一/周日编号规则不同，容易混。

![提取日期部分](/imgs/mysql/builtin-functions-reference/image-20241214162712624.png)

`EXTRACT(type FROM date)` 提取指定部分，type 可取 YEAR/MONTH/DAY/HOUR/MINUTE/SECOND 等。

![EXTRACT type 取值](/imgs/mysql/builtin-functions-reference/image-20220601162705975.png)

![EXTRACT 实测](/imgs/mysql/builtin-functions-reference/image-20241214154111955.png)

### 时间秒数互转

`TIME_TO_SEC(time)` 时间转秒（时×3600+分×60+秒），`SEC_TO_TIME(sec)` 秒转时间。

![时间秒转换](/imgs/mysql/builtin-functions-reference/image-20241214153401109.png)

### 日期运算

`DATE_ADD(d, INTERVAL n unit)` / `DATE_SUB(...)` 加减时间间隔，`ADDDATE`/`SUBDATE` 同义；unit 可取 DAY/HOUR/MONTH/YEAR 等。

![INTERVAL 取值](/imgs/mysql/builtin-functions-reference/image-20220601165055639.png)

![DATE_ADD 实测](/imgs/mysql/builtin-functions-reference/image-20241214162913900.png)

`ADDTIME/SUBTIME` 加减时间、`DATEDIFF(d1,d2)` 日期差天数、`TIMEDIFF(t1,t2)` 时间差、`LAST_DAY(d)` 当月最后一天、`FROM_DAYS/TO_DAYS`、`MAKEDATE/MAKETIME`。

![日期运算实测](/imgs/mysql/builtin-functions-reference/image-20241214163802688.png)

### 格式化与解析

`DATE_FORMAT(date, fmt)` 格式化、`TIME_FORMAT(time, fmt)`、`STR_TO_DATE(str, fmt)` 解析、`GET_FORMAT(type, format)` 取格式。

常用格式符：`%Y` 四位年、`%y` 两位年、`%m` 两位月、`%d` 两位日、`%H` 24 小时、`%i` 分钟、`%S` 秒、`%W` 星期名、`%p` AM/PM、`%%` 百分号。

本机实测：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT DATE_FORMAT('2026-12-18','%Y/%m/%d'), DATEDIFF('2026-12-18','2026-01-01');
+----------------------------------+------------------------------------+
| DATE_FORMAT('2026-12-18','%Y/%m/%d') | DATEDIFF('2026-12-18','2026-01-01') |
+----------------------------------+------------------------------------+
| 2026/12/18                       |                                351 |
+----------------------------------+------------------------------------+</code></pre>
</div>

![日期格式化](/imgs/mysql/builtin-functions-reference/image-20241214153245528.png)

## 流程控制函数

| 函数 | 作用 |
|---|---|
| `IF(cond, v1, v2)` | cond 为真返回 v1，否则 v2 |
| `IFNULL(v1, v2)` | v1 非 NULL 返回 v1，否则 v2 |
| `CASE WHEN c1 THEN r1 ... ELSE rn END` | 类似 if...else if...else |
| `CASE expr WHEN v1 THEN r1 ... END` | 类似 switch...case |

`IFNULL` 是处理 NULL 最常用的函数——给可能为空的列兜底。CASE 在 SQL 里做条件分支，比应用层判断更高效（减少往返）。

![流程控制函数实测](/imgs/mysql/builtin-functions-reference/image-20241214164007910.png)

## 加密与哈希函数

| 函数 | 作用 | 8.4 状态 |
|---|---|---|
| `MD5(str)` | MD5 哈希（32 位十六进制） | 可用 |
| `SHA(str)` / `SHA1(str)` | SHA-1 哈希（40 位） | 可用 |
| `SHA2(str, bits)` | SHA-2 系列（224/256/384/512） | 可用，比 SHA-1 安全 |
| `AES_ENCRYPT(v, key)` / `AES_DECRYPT(v, key)` | AES 加解密 | 可用 |
| `PASSWORD(str)` | 旧版密码哈希 | **8.0 移除** |
| `ENCODE(v, key)` / `DECODE(v, key)` | 旧版加解密 | **8.0 移除** |

**PASSWORD()、ENCODE()、DECODE() 在 8.0 已移除**，8.4 上调用报 1064 语法错误。本机实测：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT PASSWORD('x');
ERROR 1064 (42000) at line 1: You have an error in your SQL syntax; ...
-- PASSWORD/ENCODE/DECODE 在 8.0+ 已移除，用 MD5/SHA2/AES_* 替代

mysql&gt; SELECT MD5('123456');
+----------------------------------+
| e10adc3949ba59abbe56e057f20f883e |
+----------------------------------+</code></pre>
</div>

注意：**MD5/SHA 是哈希不是加密**（不可逆），适合校验和、密码摘要（密码要加盐并用专门算法如 bcrypt，别直接用 MD5）；需要可逆加密用 AES_ENCRYPT/AES_DECRYPT。

![加密函数实测](/imgs/mysql/builtin-functions-reference/image-20241214145952375.png)

## 信息函数

| 函数 | 作用 |
|---|---|
| `VERSION()` | 版本号 |
| `CONNECTION_ID()` | 当前连接 ID |
| `DATABASE()` / `SCHEMA()` | 当前数据库 |
| `USER()` / `CURRENT_USER()` / `SESSION_USER()` / `SYSTEM_USER()` | 当前用户（格式 用户@主机） |
| `CHARSET(s)` / `COLLATION(s)` | 字符串的字符集 / 校对规则 |

本机实测 `DATABASE()` 在未选库时返回 NULL，`USER()` 类函数里 CURRENT_USER 返回认证后的账号、USER 返回连接时指定的账号，权限判断看 CURRENT_USER。

![信息函数实测](/imgs/mysql/builtin-functions-reference/image-20241214143722522.png)

其他实用函数：`FORMAT(v,n)` 千分位格式化、`CONV(v,from,to)` 进制转换、`INET_ATON(ip)` / `INET_NTOA(n)` IP 与整数互转、`BENCHMARK(n,expr)` 重复执行测耗时、`CONVERT(v USING charset)` 转字符集。

![其他函数实测](/imgs/mysql/builtin-functions-reference/image-20241214144430245.png)

## 版本差异小结

照着 5.7 老资料写 SQL 时，这几个函数/写法在 8.4 上会出问题：

| 5.7 可用 | 8.4 状态 | 替代 |
|---|---|---|
| `PASSWORD()` | 移除，报 1064 | SHA2 / 应用层 bcrypt |
| `ENCODE()` / `DECODE()` | 移除 | AES_ENCRYPT / AES_DECRYPT |
| 整数显示宽度 `int(11)` | 废弃（不显示） | 直接写 `int` |
| `FLOAT(M,D)` / `DOUBLE(M,D)` | 废弃 | 用 DECIMAL 或直接 FLOAT |
| 查询缓存 `SQL_CACHE` | 8.0 移除 | 无（靠缓冲池） |
| `GROUP BY` 隐式排序 | 不再保证 | 显式 ORDER BY |

## 小结

内置函数按类别记：数值（取整/四舍五入/随机）、字符串（拼接/截取/填充/大小写）、日期（获取/提取/运算/格式化）、流程控制（IF/IFNULL/CASE）、加密（MD5/SHA2/AES）、信息（VERSION/USER/DATABASE）。不用死记全部，知道有哪几类、用时能查、清楚 8.4 移除了哪些就够了。记住两个高频坑：CHAR_LENGTH 与 LENGTH 在 utf8mb4 下不同、`PASSWORD/ENCODE/DECODE` 已移除。

SQL 基础组 9 篇到此全部完成，整个 MySQL 专栏 9 组 49 篇也全部写完。从导引的结构地图出发，经过 SQL、对象、引擎、索引、事务、日志、复制、运维，这条从一条 SQL 到磁盘、再到分布式系统的路径就走完了。回头看时，随时可以从首页的分组目录跳到需要的那一篇。
