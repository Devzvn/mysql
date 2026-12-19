---
title: 存储过程与函数：变量、参数与流程控制
section: 数据库对象
order: 14
description: 把一段 SQL 封装成可调用程序，分清过程与函数。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

视图是把一条 SELECT 封装起来，存储过程与函数则更进一步：把一段完整的 SQL 程序（可以带参数、变量、条件、循环）保存在服务器端，按需调用。这篇讲清两者的语法、参数、调用方式，以及它们的区别与取舍。变量、流程控制、游标的细节放在下一篇。

## 存储过程简介

**存储过程（Stored Procedure）是事先编译并存储在数据库中的一段 SQL 语句集合。** 调用时，客户端只需发出调用命令，服务器端就执行预先存好的这一系列语句。

它的本质是 SQL 语言层面的封装与重用。好处：

- 简化操作、提高 SQL 重用性；
- 减少网络传输量（不必把大量 SQL 逐条发给服务器）；
- 减少人为失误、提高效率；
- 可以通过权限控制提高数据访问安全性。

和视图相比：视图是虚拟表，通常不直接操作底层表；存储过程是程序化的 SQL，可以直接操作底层表，能完成更复杂的处理。和函数相比：存储过程没有返回值（但可以通过 OUT 参数"返回"），调用方式也不同。

## 创建存储过程

基本语法：

```sql
CREATE PROCEDURE 过程名([IN | OUT | INOUT] 参数名 参数类型, ...)
[characteristics ...]
BEGIN
    过程体
END;
```

> 原稿这里把参数类型写成 `INT/OUT/INOUT`，是个笔误——正确写法是 **IN / OUT / INOUT**（IN 表示输入）。本文已更正。

### 三种参数

- **IN**（默认）：输入参数。过程只读取它的值，调用者传入字面量或变量。
- **OUT**：输出参数。过程结束时把值写回它，调用者用变量接收。
- **INOUT**：既可传入又可返回，值只能是变量。

本机实测三种参数的用法：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>DELIMITER //
CREATE PROCEDURE p_square(IN num INT, OUT result INT)
BEGIN
  SET result = num * num;
END//
CREATE PROCEDURE p_accumulate(INOUT total INT, IN delta INT)
BEGIN
  SET total = total + delta;
END//
DELIMITER ;

SET @r = 0;
CALL p_square(7, @r);
SELECT @r AS square;          -- 49
SET @t = 10;
CALL p_accumulate(@t, 5);
SELECT @t AS accumulated;     -- 15</code></pre>
</div>

OUT 参数 `@r` 接收了平方结果 49，INOUT 参数 `@t` 从 10 变成 15——这演示了过程"返回多个值"的方式。

### DELIMITER 与过程体

在命令行客户端里，默认分隔符是 `;`。过程体内部也用 `;`，如果直接创建，客户端会在第一个内部分号处就把语句截断，导致语法错误。所以要用 `DELIMITER //` 临时把结束符改成 `//`，让整个 `BEGIN...END//` 作为一条语句发给服务器，最后再 `DELIMITER ;` 改回来。

如果过程体只有一条 SQL，可以省略 `BEGIN...END`。

### characteristics 约束

创建时可指定过程的特性：

- `LANGUAGE SQL`：过程体由 SQL 组成（当前唯一支持的语言）。
- `[NOT] DETERMINISTIC`：相同输入是否得到相同输出，默认 NOT DETERMINISTIC。
- `{CONTAINS SQL | NO SQL | READS SQL DATA | MODIFIES SQL DATA}`：声明过程体对 SQL 的使用程度，默认 CONTAINS SQL。
- `SQL SECURITY {DEFINER | INVOKER}`：以定义者还是调用者的权限执行，默认 DEFINER。
- `COMMENT '...'`：注释。

这些特性会出现在 `information_schema.ROUTINES` 里，后面查看部分能看到。

## 调用存储过程

调用用 `CALL`，语法 `CALL 过程名(参数...)`：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CALL p_square(7, @r);
SELECT @r;   -- 49</code></pre>
</div>

存储过程可以直接显示结果集（`SELECT`），也可以只通过 OUT 参数返回，取决于过程体的写法。

## 存储函数

存储函数（Stored Function）与过程类似，但**必须返回一个值**，用 `RETURNS` 声明返回类型，函数体里必须有 `RETURN` 语句。参数只能是 IN（不能指定 IN/OUT/INOUT，函数参数天然是输入）。

```sql
CREATE FUNCTION 函数名(参数名 参数类型, ...)
RETURNS 返回类型
[characteristics ...]
BEGIN
  ... 
  RETURN 值;
END
```

本机实测创建一个统计员工数的函数并像内置函数一样调用：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>DELIMITER //
CREATE FUNCTION f_emp_count() RETURNS INT
DETERMINISTIC
READS SQL DATA
BEGIN
  RETURN (SELECT COUNT(*) FROM emp);
END//
DELIMITER ;
SELECT f_emp_count() AS emp_count;   -- 4</code></pre>
</div>

存储函数的使用方法与 MySQL 内置函数完全一样——区别只是它由用户定义。

### 过程与函数的区别

| | 关键字 | 调用语法 | 返回值 | 典型用途 |
|---|---|---|---|---|
| 存储过程 | PROCEDURE | `CALL 过程()` | 0 个或多个（靠 OUT 参数） | 执行一系列操作，偏向"更新" |
| 存储函数 | FUNCTION | `SELECT 函数()` | 必须有且只有一个 | 计算并返回一个值，可嵌入查询 |

关键区别：**存储函数可以放在 SQL 语句中使用（如 SELECT 列表、WHERE 条件），存储过程不行**；反过来，存储过程能执行建表、删表、事务操作，函数不能。

## 查看、修改与删除

三种查看方式：

```sql
SHOW CREATE PROCEDURE 过程名;          -- 看创建语句
SHOW PROCEDURE STATUS [LIKE 'pattern'];-- 看状态信息
SELECT * FROM information_schema.ROUTINES
  WHERE ROUTINE_NAME='过程名' AND ROUTINE_TYPE='PROCEDURE';
```

本机实测 `information_schema.ROUTINES`，能看到过程与函数、确定性、数据访问类型、安全类型：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SELECT ROUTINE_NAME,ROUTINE_TYPE,IS_DETERMINISTIC,SQL_DATA_ACCESS,SECURITY_TYPE
FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='obj_lab';
ROUTINE_NAME   ROUTINE_TYPE  IS_DETERMINISTIC  SQL_DATA_ACCESS  SECURITY_TYPE
f_emp_count    FUNCTION      YES               READS SQL DATA   DEFINER
p_accumulate   PROCEDURE     NO                CONTAINS SQL     DEFINER
p_square       PROCEDURE     NO                CONTAINS SQL     DEFINER</code></pre>
</div>

修改用 `ALTER`（只改特性，不能改过程体——要改逻辑必须删掉重建）：

```sql
ALTER PROCEDURE 过程名 [characteristic ...];
```

删除用 `DROP`：

```sql
DROP PROCEDURE [IF EXISTS] 过程名;
DROP FUNCTION   [IF EXISTS] 函数名;
```

## 存储过程的优缺点

**优点**：一次编译多次执行，省去反复解析编译的开销；封装成模块减少开发量、结构清晰；可用权限控制增强安全性；减少网络传输；把多次数据库交互封装成一次调用。

**缺点**：

- 可移植性差——MySQL、Oracle、SQL Server 的存储过程互不通用。
- 调试困难——多数 DBMS 缺乏好用的调试工具。
- 版本管理困难——存储过程不在常规代码版本控制里，表结构变了还可能导致过程失效。
- 不适合高并发——分库分表场景下，把逻辑压在数据库端会加重数据库负担，违背"数据库只做存储"的扩展性思路。

这也解释了为什么阿里开发规范里【强制】禁止使用存储过程。是否使用要结合团队与场景权衡：掌握它是必备技能，但是否在生产大量使用，要结合具体场景判断。

## 小结

- 存储过程是保存在服务器端、可调用的 SQL 程序；函数必须返回唯一值，过程靠 OUT/INOUT 参数"返回"。
- 参数分 IN（默认）/OUT/INOUT；命令行下用 `DELIMITER //` 解决过程体内分号冲突。
- 函数用 `RETURNS` + `RETURN`，可嵌入 SQL 使用；过程用 `CALL` 调用，能做事务和 DDL。
- 用 `SHOW CREATE`、`SHOW STATUS`、`information_schema.ROUTINES` 查看；修改用 `ALTER`（仅特性），改逻辑需删后重建。
- 优点是封装、复用、减少传输；缺点是可移植性差、难调试、难做版本管理、不适合高并发。

下一篇讲变量、流程控制与游标——那是写复杂存储过程真正的"内功"。
