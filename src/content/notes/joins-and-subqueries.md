---
title: 连接与子查询：多表查询的语义与代价
section: SQL 基础
order: 10
description: 理解内外连接、UNION 与子查询的语义，避免笛卡尔积。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）。数据分散在多张表里是规范化的必然结果（上一篇讲范式），查询时就得把它们拼回来。这一篇讲连接和子查询：笛卡尔积是什么、内外自连接怎么选、UNION 和子查询各有什么语义，以及每种写法的代价。

## 多表关系与笛卡尔积

表之间的关系有三种：一对一、一对多、多对多（多对多通常靠中间表拆成两个一对多）。这是上一篇范式在实体关系上的落地。

![一对多关系：员工与部门](/imgs/mysql/joins-and-subqueries/8f0c622b587442e1bc5c5fd8659b9bfc.png)

![多对多关系：用户与角色](/imgs/mysql/joins-and-subqueries/9b3eca22f3a34d329706162a6493d146.png)

![多表关系实例：学生、课程、成绩](/imgs/mysql/joins-and-subqueries/fd123590146c4233a701c7ac0c3f0841.png)

多表查询最简单的写法是用逗号分隔表：`SELECT * FROM emp, dept`。但如果不加连接条件，结果是两张表的**笛卡尔积**——A 的每一行和 B 的每一行两两组合。原稿里 emp 17 行 × dept 6 行 = 102 行，绝大多数是无意义的组合。

![多表查询产生笛卡尔积](/imgs/mysql/joins-and-subqueries/image-20241117193538334.png)

![笛卡尔积示意](/imgs/mysql/joins-and-subqueries/ef8bd55503b84612bbb23909ac6d3492.png)

消除无效笛卡尔积的办法是加连接条件：`SELECT * FROM emp, dept WHERE emp.dept_id = dept.id`。SQL92 里笛卡尔积也叫交叉连接 `CROSS JOIN`。

![加入连接条件消除笛卡尔积](/imgs/mysql/joins-and-subqueries/893e204c8789433091740c14b6c82883.png)

![消除后的结果](/imgs/mysql/joins-and-subqueries/image-20241117193608686.png)

## 连接分类

连接分三大类：内连接（A、B 交集）、外连接（左外保留左表全部、右外保留右表全部）、自连接（表和自己连，必须用别名）。

### 内连接

只取两表匹配的行。有隐式和显式两种写法：

```sql
-- 隐式内连接（逗号 + WHERE）
SELECT e.name, d.name FROM emp e, dept d WHERE e.dept_id = d.id;
-- 显式内连接（JOIN + ON，推荐）
SELECT e.name, d.name FROM emp e INNER JOIN dept d ON e.dept_id = d.id;
```

推荐显式写法：连接条件放 `ON`、过滤条件放 `WHERE`，语义清晰，尤其在做外连接时两者的差别很关键。

![内连接示意](/imgs/mysql/joins-and-subqueries/a61453d24df34fc981b4ccf2d633066d.png)

![隐式内连接](/imgs/mysql/joins-and-subqueries/image-20241117194043154.png)

表别名能简化书写，一旦起了别名就只能用别名、不能再表名：`FROM emp e JOIN dept d`。

![使用表别名](/imgs/mysql/joins-and-subqueries/image-20241117194125098.png)

本机实测内连接：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT e.name, d.loc FROM t_emp e INNER JOIN t_dept d ON e.dept=d.dname;
+-------+--------+
| name  | loc    |
+-------+--------+
| Alice | 北京   |
| Bob   | 北京   |
| Cindy | 上海   |
| Dan   | 上海   |
| Eve   | 北京   |
+-------+--------+</code></pre>
</div>

### 外连接

左外连接保留左表全部行（右表没匹配上的补 NULL），右外连接反之。两者可以互换——把表的前后顺序调一下即可，实践中更常用左外连接。

```sql
SELECT e.*, d.name FROM emp e LEFT JOIN dept d ON e.dept_id = d.id;
SELECT d.*, e.* FROM dept d LEFT JOIN emp e ON e.dept_id = d.id;  -- 等价于右外
```

![外连接示意](/imgs/mysql/joins-and-subqueries/6a363906b5d441dc99aaa189fb971a18.png)

![左外连接](/imgs/mysql/joins-and-subqueries/image-20241117194208975.png)

![右外连接](/imgs/mysql/joins-and-subqueries/image-20241117194257265.png)

本机实测左外连接——注意 `ops` 部门没有员工，仍被保留，计数为 0（这正是外连接的意义）：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT d.dname, COUNT(e.id) AS emp_cnt
    -&gt; FROM t_dept d LEFT JOIN t_emp e ON e.dept=d.dname GROUP BY d.dname;
+-------+---------+
| dname | emp_cnt |
+-------+---------+
| dev   |       3 |
| hr    |       2 |
| ops   |       0 |   ← 无员工部门仍保留
+-------+---------+</code></pre>
</div>

一个高频陷阱：**左外连接里对右表列的过滤条件如果写在 WHERE 里，会把补 NULL 的行过滤掉，退化成内连接**。要保留左表全部，应把条件写进 `ON` 子句。

### 自连接

一张表和自己连，必须用别名区分。典型场景是查员工及其领导（领导的记录也在同一张 emp 表里）：

```sql
SELECT a.name AS 员工, b.name AS 领导
FROM emp a LEFT JOIN emp b ON a.managerid = b.id;
```

用 LEFT JOIN 才能把"没有领导的员工"也查出来。

![自连接查领导](/imgs/mysql/joins-and-subqueries/image-20241117194403819.png)

![自连接左外保留无领导员工](/imgs/mysql/joins-and-subqueries/image-20241117194423884.png)

![连接总结图](/imgs/mysql/joins-and-subqueries/7c8c0dca422a70d22f2aa5e6413cd790.jpeg)

## 联合查询 UNION

UNION 把多条 SELECT 的结果合成一个结果集。两种场景：从不同表返回结构相同的数据，或对同一表做多次查询后合并。

```sql
SELECT ... FROM A
UNION [ALL]
SELECT ... FROM B;
```

- `UNION` 去重，`UNION ALL` 不去重（更快，能用 ALL 就别用 UNION）；
- 各 SELECT 的列数、列类型必须兼容；
- 排序只能有一条 `ORDER BY`，且放在最后一条 SELECT 之后。

![UNION 联合查询](/imgs/mysql/joins-and-subqueries/image-20241117194458291.png)

![UNION 结果排序](/imgs/mysql/joins-and-subqueries/image-20241117195204152.png)

## 子查询

子查询是嵌套在 SELECT 里的 SELECT，MySQL 4.1 起支持。外部语句可以是 SELECT/INSERT/UPDATE/DELETE 任何一个。按返回结果分四类：

### 标量子查询（单个值）

返回单个值，用 `= > < <>` 比较。比如查"销售部"的员工：

```sql
SELECT * FROM emp
WHERE dept_id = (SELECT id FROM dept WHERE name='销售部');
```

![标量子查询](/imgs/mysql/joins-and-subqueries/image-20241117194541110.png)

![标量子查询日期案例](/imgs/mysql/joins-and-subqueries/image-20241117194602719.png)

### 列子查询（一列多行）

返回一列多行，用 `IN / NOT IN / ANY / SOME / ALL`。`ANY` 任一满足即可，`ALL` 全部满足才行（`SOME` 等同 `ANY`）。

![列子查询](/imgs/mysql/joins-and-subqueries/image-20241117194651220.png)

![ALL 子查询](/imgs/mysql/joins-and-subqueries/image-20241117194827096.png)

### 行子查询（一行多列）

返回一行多列，用 `= / <> / IN` 做行比较：

```sql
SELECT * FROM emp
WHERE (salary, managerid) = (SELECT salary, managerid FROM emp WHERE name='张无忌');
```

![行子查询](/imgs/mysql/joins-and-subqueries/image-20241117194906036.png)

### 表子查询（多行多列）

返回多行多列，常放 FROM 后当派生表，或配合 `IN`：

```sql
SELECT e.*, d.* FROM
  (SELECT * FROM emp WHERE entrydate > '2006-01-01') e
LEFT JOIN dept d ON e.dept_id = d.id;
```

![表子查询](/imgs/mysql/joins-and-subqueries/image-20241117194927894.png)

![子查询作为派生表](/imgs/mysql/joins-and-subqueries/image-20241117194958954.png)

本机实测列子查询：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT name FROM t_emp WHERE dept IN (SELECT dname FROM t_dept WHERE loc='北京');
+-------+
| name  |
+-------+
| Alice |
| Bob   |
| Eve   |
+-------+</code></pre>
</div>

## 语义与代价

写对之后还要考虑代价。连接和子查询在优化器手里会互相转换，理解几点很有用：

- **能改写成分层连接的子查询，优化器通常会改写**（第 24 篇的 derived_merge、子查询转连接）；8.4 有 `subquery_to_derived` 等优化开关；
- **IN 与 EXISTS 的选择**：子查询列数多、外表大时用 EXISTS 往往更好，优化器也会做 semijoin 优化（第 25 篇）；
- **避免笛卡尔积**：任何连接都要有明确条件，`CROSS JOIN` 和无条件的逗号连接会瞬间放大结果集；
- **外连接的 WHERE 陷阱**：对右表的条件写 WHERE 会退化成内连接，写 ON 才保留左表；
- **驱动表顺序**：优化器按代价决定谁当驱动表，索引建在被驱动表的连接列上通常更高效（第 24 篇详述）。

一句话：先保证语义正确（用对内外连接、条件放对位置），再看 `EXPLAIN` 确认执行计划符合预期。

## 小结

多表查询的三层要点：

1. **先消除笛卡尔积**——连接必须有条件；
2. **选对连接类型**——交集用 INNER，保留一侧用 LEFT/RIGHT，同表层级用自连接；
3. **子查询按返回形态选操作符**——标量用 `=`、列用 `IN/ANY/ALL`、行用行比较、表用派生表。

SQL 基础组只剩两篇：聚合与窗口函数、内置函数速查。下一篇讲聚合与窗口函数——从第 11 篇开始，窗口函数原稿是空的，我按 8.4 的能力完整补写。
