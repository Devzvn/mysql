---
title: 视图：虚拟表、可更新性与限制
section: 数据库对象
order: 13
description: 理解视图的定义存储、可更新条件与对优化器的影响。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

视图（View）是 MySQL 5 起支持的数据库对象。它看起来像一张表，用起来也像一张表，但它自己不存数据——它本质上是一条被保存下来的 SELECT 语句。这篇讲清楚视图是什么、怎么创建与管理、什么情况下能更新，以及它对查询意味着什么。

## 视图的概念

视图是一种虚拟表：它只包含使用时动态检索数据的查询，不像普通表那样包含真实数据。视图赖以建立的那些表称为**基表**；视图的列和行都来自定义它的查询所引用的基表。

一句话概括：**视图 = 存储起来的 SELECT 语句，自身不存储数据。**

![视图位于应用与基表之间](/imgs/mysql/views/image-20231231134232394.png)

视图的创建和删除只影响视图本身，不影响基表；但通过视图修改数据时，基表数据会随之变化，反之亦然。它提供的是一种"看数据的另一种视角"——在大型项目或表结构复杂时，把常用查询封装成视图，能简化开发、隔离敏感字段、统一查询口径。

## 创建视图

`CREATE VIEW` 的完整语法如下，方括号中的部分可选：

```sql
CREATE [OR REPLACE]
  [ALGORITHM = {UNDEFINED | MERGE | TEMPTABLE}]
  VIEW 视图名 [(字段列表)]
  AS 查询语句
  [WITH [CASCADED | LOCAL] CHECK OPTION]
```

### 单表视图

先看最基础的用法。准备一张员工表，建一个"年龄 ≥ 50"的视图：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE TABLE emp(id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20),
                 age INT, dept VARCHAR(20), salary DECIMAL(10,2));
INSERT INTO emp(name,age,dept,salary) VALUES
  ('Alice',30,'dev',9000),('Bob',52,'dev',15000),
  ('Cindy',45,'hr',8000),('Dan',60,'hr',20000);
CREATE VIEW v_emp_over50 AS
  SELECT id,name,age,dept FROM emp WHERE age&gt;=50;
SELECT * FROM v_emp_over50;
id	name	age	dept
2	Bob	52	dev
4	Dan	60	hr</code></pre>
</div>

也可以在视图名后括号里指定字段名，个数要与 SELECT 中的字段数一致。视图字段重命名后，外部就按新名字访问：

```sql
CREATE VIEW v_emp_named(emp_id, emp_name, emp_age)
AS SELECT id, name, age FROM emp;
```

![创建单表视图](/imgs/mysql/views/image-20241212234019332.png)

![带字段列表的视图](/imgs/mysql/views/image-20241212234031649.png)

### 多表视图

视图可以基于 JOIN，把多张表的列组合成一个逻辑表；也可以用函数对数据做格式化。

```sql
CREATE VIEW v_emp_dept AS
SELECT e.id, e.name, e.age, d.dept_name
FROM emp e JOIN dept d ON e.dept_id = d.id;
```

![创建多表视图](/imgs/mysql/views/image-20241212234937720.png)

![带格式化字段的多表视图](/imgs/mysql/views/image-20241212235406422.png)

![指定字段名的多表视图](/imgs/mysql/views/image-20241212235130828.png)

### 基于视图创建视图

视图之上还能再建视图（嵌套视图）。这在拆解复杂查询时有用，但嵌套层级过深会让维护变困难——后面的"限制"一节会讲。

![基于视图创建视图](/imgs/mysql/views/image-20241212235720282.png)

## 查看视图

视图在 `SHOW TABLES` 里和普通表一起列出。`DESC` 可以看结构，`SHOW TABLE STATUS` 里 `Comment` 为 `VIEW` 表明它是视图，其余统计信息多为 NULL（因为它不存数据）。最常用的是 `SHOW CREATE VIEW`，能看到完整定义：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SHOW CREATE VIEW v_emp_over50\G
                View: v_emp_over50
         Create View: CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost`
           SQL SECURITY DEFINER VIEW `obj_lab`.`v_emp_over50` AS
           select ... from `obj_lab`.`emp` where (`emp`.`age` &gt;= 50)
character_set_client: utf8mb4
collation_connection: utf8mb4_0900_ai_ci</code></pre>
</div>

更结构化的信息在 `information_schema.VIEWS` 里，其中 `IS_UPDATABLE` 直接告诉我们这个视图是否可更新：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SELECT TABLE_NAME,CHECK_OPTION,IS_UPDATABLE,DEFINER,SECURITY_TYPE
FROM information_schema.VIEWS WHERE TABLE_SCHEMA='obj_lab';
TABLE_NAME      CHECK_OPTION  IS_UPDATABLE  DEFINER       SECURITY_TYPE
v_emp_over50    NONE          YES           root@localhost  DEFINER</code></pre>
</div>

![SHOW TABLES 查看视图](/imgs/mysql/views/image-20241212235838373.png)

`SHOW TABLE STATUS LIKE 视图名\G` 也能看视图属性，其中 `Comment` 为 `VIEW` 表明这是视图，其余统计信息多为 NULL：

![SHOW TABLE STATUS 查看视图](/imgs/mysql/views/image-20241213000033152.png)

![DESC 查看视图结构](/imgs/mysql/views/image-20241212235925973.png)

![SHOW CREATE VIEW](/imgs/mysql/views/image-20241213000130325.png)

## 修改与删除视图

修改视图有两种写法：`CREATE OR REPLACE VIEW`（存在则替换）和 `ALTER VIEW`。前者更常用，语法与创建一致。删除用 `DROP VIEW`——只删定义，不删基表数据：

```sql
CREATE OR REPLACE VIEW v_emp_over50 AS
  SELECT id,name,age FROM emp WHERE age >= 55;

ALTER VIEW v_emp_over50 AS
  SELECT id,name FROM emp WHERE age >= 40;

DROP VIEW IF EXISTS v_emp_over50;
```

![CREATE OR REPLACE 修改视图](/imgs/mysql/views/image-20241213000408684.png)

![ALTER VIEW 修改视图](/imgs/mysql/views/image-20241213000528866.png)

一个坑：如果视图 a、b 上又建了视图 c，删掉 a 或 b 会让 c 查询失败。这时 c 需要手动删除或重建，否则留下隐患。

## 更新视图数据

### 简单视图可以更新

当视图的行与基表的行一一对应时，通过视图 INSERT/UPDATE/DELETE 会作用到基表。本机实测更新一个简单视图：

```sql
CREATE VIEW v_updatable AS SELECT id,name,age,dept FROM emp WHERE age>40;
UPDATE v_updatable SET dept='sales' WHERE id=2;   -- 基表 emp 的 dept 也被改
```

原稿用 `user_degree_view` 演示了通过视图改基表后查询结果的变化。这个"改视图即改基表"的特性，是视图最容易误用的地方——生产上通常只把视图当只读窗口。

![通过视图更新基表数据](/imgs/mysql/views/image-20241213001109489.png)

![删除基表数据后视图的变化](/imgs/mysql/views/image-20241213001338534.png)

### 不可更新的视图

视图要可更新，行与基表行必须存在一对一关系。以下情况会让它不可更新：

- 指定了 `ALGORITHM=TEMPTABLE`；
- 视图未包含基表中所有"非空且无默认值"的列（影响 INSERT）；
- SELECT 中含 JOIN、DISTINCT、聚合函数、GROUP BY、HAVING、UNION、子查询；
- 字段列表用了数学表达式或子查询（影响对应字段的 UPDATE）；
- 基于另一个不可更新视图。

本机实测：聚合视图 `IS_UPDATABLE=NO`，向 `TEMPTABLE` 视图 INSERT 直接报错：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE VIEW v_agg AS SELECT dept,COUNT(*) cnt,AVG(salary) avg_sal
  FROM emp GROUP BY dept;
SELECT TABLE_NAME,IS_UPDATABLE FROM information_schema.VIEWS
  WHERE TABLE_SCHEMA='obj_lab';
v_agg           NO
v_updatable     YES

INSERT INTO v_temp VALUES(...);
ERROR 1471 (HY000): The target table v_temp of the INSERT is not insertable-into</code></pre>
</div>

## ALGORITHM 与 WITH CHECK OPTION

这两个选项决定了视图的行为，原稿一带而过，这里补上。

**ALGORITHM** 决定 MySQL 怎么处理视图：

- `MERGE`：把视图定义与外层查询合并成一条查询执行，通常更高效。
- `TEMPTABLE`：先执行视图查询生成临时表，再对临时表做外层查询；因为隔了一层，不可更新。
- `UNDEFINED`（默认）：由优化器自行选择 MERGE 还是 TEMPTABLE。

**WITH CHECK OPTION** 约束通过视图做的修改必须仍落在视图可见范围内。本机实测：一个 `age>=50` 的视图加了 `CASCADED CHECK OPTION` 后，试图把某行年龄改成 30（跑出视图范围）被拒绝：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE OR REPLACE VIEW v_check AS
  SELECT id,name,age FROM emp WHERE age&gt;=50
  WITH CASCADED CHECK OPTION;
SELECT TABLE_NAME,CHECK_OPTION,IS_UPDATABLE FROM information_schema.VIEWS
  WHERE TABLE_NAME='v_check';
v_check   CASCADED   YES
UPDATE v_check SET age=30 WHERE id=2;
ERROR 1369 (HY000): CHECK OPTION failed 'obj_lab.v_check'</code></pre>
</div>

`CASCADED` 会检查本视图及所有底层视图，`LOCAL` 只检查本视图。这个选项对"只能通过视图看到符合条件的数据"这类安全场景很有用。

## 视图的优缺点

**优点**：简化操作（不用关心表结构和 JOIN 细节）、减少数据冗余（只存查询不存数据）、数据安全（可用视图隔离敏感列并配合权限控制）、适应灵活需求（改视图比改表结构成本低）、分解复杂查询。

**不足**：基表结构变更后相关视图要及时维护，嵌套视图维护复杂、可读性差；视图过多会推高数据库维护成本。

版本注意：`SHOW CREATE VIEW` 输出中的 `DEFINER`、`SQL SECURITY`、`character_set_client` 等字段在 5.7 与 8.4 都存在，但 8.0 起默认认证插件改为 `caching_sha2_password`，_DEFINER 用户的认证方式随之变化；跨实例迁移视图时要留意 DEFINER 用户是否存在，否则可能报"definer 不存在"。

## 小结

- 视图是保存的 SELECT，自身不存数据；创建/删除不影响基表，通过视图改数据会影响基表。
- 用 `SHOW CREATE VIEW` 看定义，`information_schema.VIEWS.IS_UPDATABLE` 判断是否可更新。
- 简单视图可更新；含 JOIN/聚合/DISTINCT/GROUP BY/子查询或用 TEMPTABLE 算法的视图不可更新。
- `ALGORITHM` 有 UNDEFINED（默认）/MERGE/TEMPTABLE 三种；`WITH CHECK OPTION` 约束修改不能跑出视图范围。
- 视图主要用于简化查询与数据隔离，不推荐作为写入通道；生产上注意 DEFINER 与嵌套视图维护成本。

下一篇讲存储过程与函数——把一段 SQL 封装成可调用的服务器端程序。
