---
title: 单表查询：书写顺序与逻辑执行顺序
section: SQL 基础
order: 9
description: 把 SELECT 的书写顺序与逻辑执行顺序对齐到真实结果。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）。SELECT 用得最多，也最容易因为"书写顺序≠执行顺序"写出错误结果。这一篇把单表 SELECT 的完整形态讲清，并反复强调一个核心：**SQL 按 `SELECT → FROM → WHERE → GROUP BY → HAVING → ORDER BY → LIMIT` 书写，但数据库按 `FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT` 的逻辑顺序执行**。理解了后者，很多"为什么别名不能在 WHERE 用""为什么 WHERE 不能用聚合函数"就迎刃而解。

## SQL 书写规范

几个基本规则：SQL 可写一行或多行（子句分行、适当缩进更可读）；每条命令以 `;` 或 `\g`/`\G` 结束；关键字不能缩写或分行；括号和引号成对；字符串和日期用单引号，别名建议双引号。

注释有三种：`# 注释`（MySQL 特有）、`-- 注释`（后面必须有空格）、`/* 注释 */`。

大小写方面：Windows 下 MySQL 大小写不敏感，Linux 下库名、表名、表别名、变量名严格区分大小写，而关键字、函数名、列名、列别名忽略大小写。推荐统一写法——**库名表名字段名小写，关键字函数名大写**。

命名上：对象名不超过 30 字符、只用字母数字下划线、不和保留字冲突（冲突用反引号 `` ` `` 引起来）。

## SELECT 基础

### 查询列与别名

`SELECT 列 FROM 表`，`*` 查全部列，指定列名只查需要的列。生产环境不建议用 `*`：多取不需要的列浪费网络传输，还可能让覆盖索引失效。

![SELECT 查询全部](/imgs/mysql/select-basics/image-20241215204032021.png)

![SELECT 查询指定列](/imgs/mysql/select-basics/image-20241215204042752.png)

别名让列名更可读，用 `AS` 或直接用空格，别名有空格或特殊字符时用双引号：

```sql
SELECT employee_id id, first_name, phone_number AS number FROM employees;
```

![列别名](/imgs/mysql/select-basics/image-20241215204056533.png)

### DISTINCT 去重

`SELECT DISTINCT col FROM tbl` 过滤重复值。注意 DISTINCT 作用在所有选中列的组合上，不是只对第一列。

![DISTINCT 去重](/imgs/mysql/select-basics/image-20241215204107062.png)

### WHERE 过滤

`WHERE` 紧跟 `FROM`，把不满足条件的行过滤掉：

```sql
SELECT * FROM employees WHERE employee_id = 100;
```

![WHERE 过滤](/imgs/mysql/select-basics/image-20241215204124904.png)

### NULL 与着重号

NULL 不等于 0、`''` 或 `'null'`，判断要用 `IS NULL` / `IS NOT NULL`，不能用 `=`。NULL 参与算术或比较运算通常返回 NULL。

![IS NOT NULL 查询](/imgs/mysql/select-basics/image-20241215204141253.png)

字段名和保留字冲突时用反引号引起来：

![着重号](/imgs/mysql/select-basics/image-20241215204210261.png)

### 查询常数

SELECT 可以带常量列，常和别名一起用：

```sql
SELECT '星辰科技' AS "公司名", employee_id, first_name FROM employees;
```

![查询常数](/imgs/mysql/select-basics/image-20241215204224224.png)

## 运算符

### DUAL 表与算术运算

DUAL 是 MySQL 的虚拟表（一行一列），用于在没有真实表时测试表达式。算术运算符 `+ - * /`：`+` 在 MySQL 里只表示数值相加（不像 Java 能拼字符串），非数值会尝试转数值，转失败按 0；除以 0 返回 NULL。字符串拼接要用 `CONCAT()`。

![算术运算](/imgs/mysql/select-basics/image-20241215204237943.png)

### 比较运算

比较结果为 1（真）、0（假）或 NULL。几个易错点：

- `=` 两边有 NULL 结果为 NULL；`<=>`（安全等于）两边都是 NULL 时返回 1；
- `!=` / `<>` 不能判断 NULL；
- 字符串按 ANSI 编码比，整数按数值比，整数和字符串比较时字符串转数字；
- `IS NULL`、`ISNULL()` 判空，`IS NOT NULL` 判非空；
- `LEAST`/`GREATEST` 返回一组值的最小/最大，含 NULL 则返回 NULL。

![等号运算](/imgs/mysql/select-basics/image-20241215204253519.png)

![安全等于运算](/imgs/mysql/select-basics/image-20241215204303483.png)

![不等于运算](/imgs/mysql/select-basics/image-20241215204315310.png)

![非符号运算符一览](/imgs/mysql/select-basics/image-20220531154418141.png)

![空运算符](/imgs/mysql/select-basics/image-20241215204327240.png)

![非空运算符](/imgs/mysql/select-basics/image-20241215204338008.png)

![最小值运算](/imgs/mysql/select-basics/image-20241215204403378.png)

![最大值运算](/imgs/mysql/select-basics/image-20241215204422348.png)

### 范围与集合运算

- `BETWEEN a AND b`：闭区间 `[a, b]`，含端点；
- `IN (...)`：在集合内；`NOT IN` 不在；**集合里有 NULL 会让结果变 NULL**，这是常见陷阱；
- `LIKE`：模糊匹配，`%` 匹配任意多个字符（含 0 个），`_` 匹配恰好一个字符；
- `ESCAPE`：转义通配符，默认转义符是 `\`；
- `REGEXP`：正则匹配。

![BETWEEN AND](/imgs/mysql/select-basics/image-20241215204540768.png)

![IN 运算](/imgs/mysql/select-basics/image-20241215204602221.png)

![NOT IN 运算](/imgs/mysql/select-basics/image-20241215204630179.png)

![LIKE 模糊匹配](/imgs/mysql/select-basics/image-20241215205534682.png)

![LIKE 下划线匹配](/imgs/mysql/select-basics/image-20241215205453148.png)

![ESCAPE 转义](/imgs/mysql/select-basics/image-20241215210251578.png)

![REGEXP 正则](/imgs/mysql/select-basics/image-20241215211524032.png)

### 逻辑、位运算与优先级

逻辑运算符 `AND/&&`、`OR/||`、`NOT/!`、`XOR` 返回 1/0/NULL。位运算在二进制上进行（`& | ^ ~ << >>`）。多运算符混用时按优先级计算，拿不准就加括号。

![逻辑运算符](/imgs/mysql/select-basics/image-20220531195405333.png)

![位运算符](/imgs/mysql/select-basics/image-20220531195442995.png)

![运算符优先级](/imgs/mysql/select-basics/image-20220531195522668.png)

## ORDER BY 排序

`ORDER BY col1 ASC, col2 DESC` 排序，ASC 升序（默认）、DESC 降序，可多列。可以用不在 SELECT 列表里的列排序；多列排序时第一列值相同才比较第二列。

![单列降序排序](/imgs/mysql/select-basics/image-20241215221206490.png)

![多列排序](/imgs/mysql/select-basics/image-20241215221328268.png)

## LIMIT 分页

`LIMIT n` 取前 n 行；`LIMIT offset, n` 从第 offset 行（从 0 计）取 n 行；也支持 `LIMIT n OFFSET offset`。分页公式：`LIMIT (页码-1)*每页数, 每页数`。

LIMIT 必须放整条 SELECT 的最后。它不只是分页工具——知道只需要 1 行时写 `LIMIT 1`，优化器找到一条就停，不用扫完整表。

![LIMIT 取前几条](/imgs/mysql/select-basics/image-20241215221904087.png)

![LIMIT 分页](/imgs/mysql/select-basics/image-20241215221917888.png)

## 书写顺序 vs 逻辑执行顺序

这是本篇最重要的一节。一条完整的 SELECT 长这样：

```sql
SELECT DISTINCT col1, AVG(col2) AS a       -- ⑤ 投影
FROM tbl                                    -- ① 定位表
WHERE col3 > 10                             -- ② 过滤行
GROUP BY col1                               -- ③ 分组
HAVING AVG(col2) > 5                        -- ④ 过滤组
ORDER BY a DESC                             -- ⑥ 排序
LIMIT 10;                                   -- ⑦ 限量
```

**书写顺序**是 SELECT → FROM → WHERE → GROUP BY → HAVING → ORDER BY → LIMIT。

**逻辑执行顺序**是 FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT。

这个顺序解释了一系列现象：

- **别名不能在 WHERE 里用**：SELECT（投影、生成别名）在 WHERE 之后执行，WHERE 阶段别名还不存在；
- **WHERE 不能用聚合函数、HAVING 可以**：WHERE 在分组前过滤行，那时还没有组、没有聚合值；HAVING 在分组后，可以用；
- **ORDER BY 可以用别名**：它在 SELECT 之后执行，别名已经生成；
- **GROUP BY 后的列才出现在结果里**：分组把多行压成一行，SELECT 只能取分组列或聚合值。

第 2 篇用 `OPTIMIZER_TRACE` 看到的 `join_preparation → join_optimization → join_execution` 三阶段，正是优化器把这条书写顺序的 SQL 重排成高效执行计划的过程。写 SQL 时脑子里装着逻辑执行顺序，就不用死记这些规则。

## 小结

单表 SELECT 的核心不是记住每个子句，而是理解逻辑执行顺序：先定表、再过滤行、分组、过滤组、投影、排序、限量。别名和聚合函数能用在哪一层，全都由此决定。运算符部分重点记 `NULL` 的比较规则和 `IN` 遇 NULL 的陷阱，这两个是实际查询里最隐蔽的 bug 来源。

下一篇讲连接与子查询——当数据分散在多张表里，怎么把它们正确地拼回来，以及每种拼法的代价。
