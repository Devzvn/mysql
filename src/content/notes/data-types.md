---
title: 数据类型：整数、定点、时间与字符串的代价
section: SQL 基础
order: 5
description: 按存储、范围与比较规则选择列类型，避开常见隐式转换。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。建表时每一列都要选类型，选择的核心是在**存储空间、取值范围、精度和比较规则**之间权衡。这一篇按类别把常用类型讲清，并标出 8.4 相对 5.7 的变化——很多老教程里的写法在 8.4 上已经废弃。

## 类型全景

MySQL 的类型大致分这些类：整数（TINYINT/INT/BIGINT 等）、浮点（FLOAT/DOUBLE）、定点（DECIMAL）、位（BIT）、日期时间（DATE/DATETIME/TIMESTAMP 等）、字符串（CHAR/VARCHAR/TEXT 等）、枚举与集合（ENUM/SET）、二进制（BLOB 系列）、JSON、空间类型。本篇聚焦前七类日常最常用的，JSON 在第 5 组之后遇到时再展开。

## 整数类型：范围与存储

五种整数类型的字节数和范围：

| 类型 | 字节 | 有符号范围 | 无符号范围 |
|---|---|---|---|
| TINYINT | 1 | -128~127 | 0~255 |
| SMALLINT | 2 | -32768~32767 | 0~65535 |
| MEDIUMINT | 3 | -8388608~8388607 | 0~16777215 |
| INT / INTEGER | 4 | -21亿~21亿 | 0~43亿 |
| BIGINT | 8 | -9223372036854775808~... | 0~18446744073709551615 |

选类型的原则是**先保证不越界，再考虑省空间**。系统故障的成本远高于多占几个字节的存储。比如商品编号用 INT，虽然 SMALLINT 更省，但日均上下架累积下来可能超过 65535，用 SMALLINT 就是埋雷。

### 显示宽度已成历史

原稿花篇幅讲 `INT(M)` 的显示宽度、`ZEROFILL` 补零。这些在 **8.0.17 起已废弃**，8.4 里整数类型不再显示宽度。本机两版对照：

```sql
CREATE TABLE t_int(x INT, y INT UNSIGNED);
DESC t_int;
```

MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>+-------+----------+------+-----+---------+-------+
| Field | Type     | Null | Key | Default | Extra |
+-------+----------+------+-----+---------+-------+
| x     | int      | YES  |     | NULL    |       |
| y     | int unsigned | YES |   | NULL    |       |
+-------+----------+------+-----+---------+-------+</code></pre>
</div>

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>+-------+--------------+------+-----+---------+-------+
| x     | int(11)      | YES  |     | NULL    |       |
| y     | int(10) unsigned | YES |   | NULL    |       |
+-------+--------------+------+-----+---------+-------+</code></pre>
</div>

5.7 显示的 `int(11)`、`int(10) unsigned` 里的数字只是**显示宽度**，和存储大小、取值范围毫无关系——`int(3)` 和 `int(11)` 在磁盘上都占 4 字节。它只在配 `ZEROFILL` 时补零有用，而这一整套在 8.4 都不再显示。看到老代码里的 `int(11)`，当它是 `int` 即可。

![整数类型默认值说明](/imgs/mysql/data-types/image-20241212223239399.png)

![整数类型表结构](/imgs/mysql/data-types/image-20241212223221816.png)

`UNSIGNED` 属性仍然有效（把负数范围让给正数，TINYINT 从 127 上限提到 255），阿里开发手册也建议非负字段加 UNSIGNED。

## 浮点与定点：精度是分水岭

### 浮点不精确

FLOAT（4 字节，单精度）、DOUBLE（8 字节，双精度）用二进制存储，像 `9.625`（二进制 1001.101）能精确表示，但 `9.624` 这类尾数不是 0 或 5 的数只能近似。误差会累积。本机实测：

```sql
CREATE TABLE t_float(f1 DOUBLE, d1 DECIMAL(10,2));
INSERT INTO t_float VALUES(0.47,0.47),(0.44,0.44),(0.19,0.19);
SELECT SUM(f1) AS sum_double, SUM(d1) AS sum_decimal FROM t_float;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+--------------------+-------------+
| sum_double         | sum_decimal |
+--------------------+-------------+
| 1.0999999999999999 | 1.10        |
+--------------------+-------------+</code></pre>
</div>

期望的 1.1，DOUBLE 得到 `1.0999999999999999`，FLOAT 误差更大。**涉及金额一律用 DECIMAL，禁止用 FLOAT/DOUBLE**——这是阿里开发手册的强制条款，也是无数精度事故换来的共识。浮点仅适合能容忍微小误差的科学计算场景。

### DECIMAL 是精准的

DECIMAL(M,D)：M 是总位数（精度，1~65），D 是小数位（标度，0~30 且不超过 M），默认 `DECIMAL(10,0)`。它**在 MySQL 内部以字符串形式存储**，所以精准。存储开销按 M 算，约 M+2 字节，比同长度浮点占空间多——这是精准的代价。

另外，8.0.17 起 `FLOAT(M,D)`、`DOUBLE(M,D)` 的写法也废弃了，和整数显示宽度一样属于"看得见但没意义"的老语法。

![DOUBLE 求和误差](/imgs/mysql/data-types/image-20241212223936374.png)

![SUM 结果](/imgs/mysql/data-types/image-20241212224001607.png)

## 日期时间：DATETIME 还是 TIMESTAMP

| 类型 | 字节 | 格式 | 范围 |
|---|---|---|---|
| YEAR | 1 | YYYY | 1901~2155 |
| DATE | 3 | YYYY-MM-DD | 1000-01-01~9999-12-31 |
| TIME | 3 | HH:MM:SS | -838:59:59~838:59:59 |
| DATETIME | 8 | YYYY-MM-DD HH:MM:SS | 1000-01-01~9999-12-31 |
| TIMESTAMP | 4 | 带时区 | 1970-01-01~2038-01-19 UTC |

几个关键点：

- **TIME 的范围远超一天**：因为它还能表示时间间隔，所以能到 838 小时。
- **TIMESTAMP 有 2038 问题**：上限是 2038-01-19 03:14:07 UTC（4 字节秒级时间戳的极限），且它会按会话时区转换存储/显示。DATETIME 范围大、不带时区转换，是更稳妥的默认选择。
- 需要记录"创建时间/更新时间"且希望省空间、自动带时区语义时，TIMESTAMP 仍有价值，但要意识到 2038 天花板。

原稿建议"日期时间就用 DATETIME"，对多数业务场景是合理的默认。

## 字符串：CHAR、VARCHAR、TEXT、ENUM、SET

- **CHAR(M)**：定长，最多 255 字符。存入时右侧补空格，取出时去掉。适合长度几乎相等的数据（如手机号、MD5）。
- **VARCHAR(M)**：变长，按实际长度存，额外占 1~2 字节记录长度。上限受行大小约束，阿里手册建议不超过 5000，超过就拆到 TEXT 独立表。
- **TEXT 系列**：TINYTEXT/TEXT/MEDIUMTEXT/LONGTEXT，存大文本，不能设默认值，索引要指定前缀长度。方便但效率不如 CHAR/VARCHAR。
- **ENUM**：枚举，从预设成员里选**一个**，1~255 个成员占 1 字节。适合状态、性别这类固定取值。
- **SET**：集合，可同时选**多个**成员，按成员数占 1~8 字节。

CHAR 与 VARCHAR 的选择核心是"长度是否接近"：接近用 CHAR（省去长度字节、定长处理快），差异大用 VARCHAR（省空间）。

## 选择建议速查

综合原稿和阿里《Java 开发手册》的 MySQL 规约：

1. 整数能用 TINYINT/SMALLINT 就别用 BIGINT，但**前提是确认不越界**；
2. 非负字段加 `UNSIGNED`；
3. **小数一律 DECIMAL，禁用 FLOAT/DOUBLE**；
4. 长度接近的字符串用 CHAR，变长用 VARCHAR（≤5000），超长拆 TEXT 独立表；
5. 日期时间默认 DATETIME，需要时区语义再考虑 TIMESTAMP；
6. 状态类固定取值用 ENUM 或 TINYINT 字典，别用自由字符串。

## 小结

类型的本质是"用多少空间、能表示多大范围、比较是否精确"。8.4 相对 5.7 最直观的变化是**显示宽度退出历史舞台**（`int(11)` → `int`），但 UNIGNED、DECIMAL 精准性、TIMESTAMP 2038 这些底层事实没变。选类型时先可靠性后空间，金额必用 DECIMAL，这两条记住就不会出大问题。

下一篇讲约束——NOT NULL、UNIQUE、PRIMARY KEY、AUTO_INCREMENT、FOREIGN KEY、CHECK，以及 8.0 之后 CHECK 和自增持久化的行为变化。
