---
title: 聚合、GROUP BY 与窗口函数
section: SQL 基础
order: 11
description: 比较分组聚合与窗口计算，覆盖 MySQL 8 的窗口函数。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）。这一篇解决一类常见需求：对数据做汇总和排名。先讲传统的聚合函数与 GROUP BY 分组，再讲 MySQL 8.0 才引入的**窗口函数**——它解决了"既要明细、又要汇总"这个 GROUP BY 做不到的场景。窗口函数原稿没有内容，本篇按 8.4 的实际能力完整补写。

## 聚合函数

聚合函数运行在一组行上，计算并返回**单个值**。五个常用函数：AVG、COUNT、MAX、MIN、SUM。

![staff 测试数据](/imgs/mysql/aggregation-and-window/image-20231230002221739.png)

### 五个函数

- **AVG(col)**：平均值，只算非 NULL，参数必须是数值列；
- **COUNT(*)**：数所有行（含 NULL）；**COUNT(col)**：数该列非 NULL 的行——这是最常用的区别；
- **MAX(col) / MIN(col)**：最大/最小，可用于数值、日期、文本（文本按排序取首尾），忽略 NULL；
- **SUM(col)**：求和，可做表达式如 `SUM(age*id)`，忽略 NULL。

![AVG 平均年龄](/imgs/mysql/aggregation-and-window/image-20231230001101869.png)

![AVG 带条件](/imgs/mysql/aggregation-and-window/image-20231230001132151.png)

![COUNT 总数](/imgs/mysql/aggregation-and-window/image-20231230001818898.png)

![COUNT 有邮箱的人数](/imgs/mysql/aggregation-and-window/image-20231230002612559.png)

![MAX](/imgs/mysql/aggregation-and-window/image-20231230003947238.png)

![MIN](/imgs/mysql/aggregation-and-window/image-20231230124526675.png)

![SUM](/imgs/mysql/aggregation-and-window/image-20231230124623023.png)

![SUM 表达式](/imgs/mysql/aggregation-and-window/image-20231230124920212.png)

所有聚合函数默认忽略 NULL（COUNT(*) 除外）。`DISTINCT` 可让聚合只算不同值，如 `AVG(DISTINCT age)`；但 `COUNT(*)` 不能用 DISTINCT，MAX/MIN 用 DISTINCT 没意义。

![AVG DISTINCT](/imgs/mysql/aggregation-and-window/image-20231230125440276.png)

## GROUP BY 分组

聚合默认对全表算，"每个城市各自的平均年龄"就要分组。

```sql
SELECT city, AVG(age) AS avg_age FROM staff GROUP BY city;
```

![GROUP BY 分组](/imgs/mysql/aggregation-and-window/image-20231230130726412.png)

几条重要规则：

- SELECT 里非聚合列必须出现在 GROUP BY 中（8.0 对 ONLY_FULL_GROUP_BY 的检查更严格）；
- 分组列有 NULL 时，所有 NULL 归为一组；
- GROUP BY 在 WHERE 之后、ORDER BY 之前执行；
- `WITH ROLLUP` 在结果末尾追加一行总计。

![WITH ROLLUP 汇总](/imgs/mysql/aggregation-and-window/image-20231230133521610.png)

![分组结果](/imgs/mysql/aggregation-and-window/image-20231230133645250.png)

### HAVING 过滤分组

WHERE 过滤行（分组前），HAVING 过滤组（分组后），HAVING 可以用聚合函数：

```sql
SELECT city, AVG(age) AS avg_age
FROM staff
GROUP BY city
HAVING AVG(age) > 25;
```

![HAVING 过滤分组](/imgs/mysql/aggregation-and-window/image-20231230134036363.png)

### 分组排序

GROUP BY 的结果最好用 ORDER BY 明确排序，别依赖分组的默认顺序：

```sql
SELECT city, AVG(age) AS avg_age FROM staff GROUP BY city ORDER BY avg_age;
```

![分组排序](/imgs/mysql/aggregation-and-window/image-20231230134721247.png)

本机实测一条完整的分组查询：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT dept, COUNT(*) cnt, AVG(salary) avg_sal, MAX(salary) max_sal
    -&gt; FROM t_emp GROUP BY dept HAVING COUNT(*) >= 2 ORDER BY avg_sal DESC;
+------+-----+--------------+----------+
| dept | cnt | avg_sal      | max_sal  |
+------+-----+--------------+----------+
| hr   |   2 | 14000.000000 | 20000.00 |
| dev  |   3 | 11000.000000 | 15000.00 |
+------+-----+--------------+----------+</code></pre>
</div>

### GROUP BY 的局限

GROUP BY 把多行压成一行，明细就没了。"查每个员工，同时显示他所在部门的平均工资"——既要保留每个人的明细，又要带上组汇总，GROUP BY 做不到（子查询或自连接能绕，但笨重）。这正是窗口函数要解决的问题。

## 窗口函数（MySQL 8.0+）

窗口函数对**每一行**计算，基于一个"窗口"（相关行的集合）做聚合或排名，但**不把多行折叠成一行**——结果行数不变，每行多出一个计算列。

> 版本提示：窗口函数是 MySQL **8.0 引入**的，5.7 不支持。这是 8.x 相对 5.7 最有价值的新特性之一。

### 基本语法

```sql
<窗口函数> OVER (
  [PARTITION BY 列]       -- 分区，类似 GROUP BY，但不折叠行
  [ORDER BY 列]           -- 窗口内排序
  [ROWS/RANGE 窗口帧]     -- 窗口范围
)
```

三类常用函数：

- **排名**：ROW_NUMBER、RANK、DENSE_RANK；
- **聚合**：SUM、AVG、COUNT、MAX、MIN 用作窗口函数；
- **取值**：LAG、LEAD、FIRST_VALUE、LAST_VALUE、NTH_VALUE。

### 排名函数：ROW_NUMBER / RANK / DENSE_RANK

三者区别在于遇到并列值：

- `ROW_NUMBER()`：逐行编号 1,2,3...，不并列；
- `RANK()`：并列同名次，跳过后续名次（1,2,2,4）；
- `DENSE_RANK()`：并列同名次，不跳号（1,2,2,3）。

本机实测（同一部门内按薪资降序排名）：

<div class="run-result">
<p>运行结果</p>
<pre><code>mysql&gt; SELECT name, dept, salary,
    -&gt;   ROW_NUMBER() OVER (PARTITION BY dept ORDER BY salary DESC) AS rn,
    -&gt;   RANK()       OVER (PARTITION BY dept ORDER BY salary DESC) AS rk,
    -&gt;   SUM(salary)  OVER (PARTITION BY dept) AS dept_sum
    -&gt; FROM t_emp ORDER BY dept, salary DESC;
+-------+------+----------+----+----+----------+
| name  | dept | salary   | rn | rk | dept_sum |
+-------+------+----------+----+----+----------+
| Bob   | dev  | 15000.00 |  1 |  1 | 33000.00 |
| Alice | dev  |  9000.00 |  2 |  2 | 33000.00 |
| Eve   | dev  |  9000.00 |  3 |  2 | 33000.00 |  ← 并列：rn 继续，rk 相同
| Dan   | hr   | 20000.00 |  1 |  1 | 28000.00 |
| Cindy | hr   |  8000.00 |  2 |  2 | 28000.00 |
+-------+------+----------+----+----+----------+</code></pre>
</div>

注意 Alice 和 Eve 薪资相同：ROW_NUMBER 给 2、3（不并列），RANK 都给 2，且部门内 `dept_sum` 每行都重复显示 33000——**明细保留了，汇总也带上了**，这正是窗口函数相对 GROUP BY 的优势。

### 聚合窗口函数

SUM/AVG/COUNT 等配合 OVER 就成了窗口聚合。上面的 `dept_sum` 就是按部门分区求和。常见用法还有累计求和：

```sql
SELECT name, salary,
  SUM(salary) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_total
FROM t_emp;
```

`ROWS BETWEEN ... AND ...` 定义窗口帧——从分区第一行到当前行，就是逐行累加的累计值。写法要点：

- `UNBOUNDED PRECEDING`：分区第一行；
- `CURRENT ROW`：当前行；
- `UNBOUNDED FOLLOWING`：分区最后一行；
- `N PRECEDING` / `N FOLLOWING`：前后 N 行。

省略窗口帧时，有 ORDER BY 默认 `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`，没有 ORDER BY 则整分区都算。

### LAG / LEAD：取前后行的值

LAG(col, n) 取当前行**往前** n 行的值，LEAD 取**往后** n 行的值，常用于计算环比、同比、相邻记录差值：

```sql
SELECT name, salary,
  LAG(salary, 1)  OVER (ORDER BY id) AS prev_salary,
  LEAD(salary, 1) OVER (ORDER BY id) AS next_salary,
  salary - LAG(salary, 1) OVER (ORDER BY id) AS diff
FROM t_emp;
```

没有前一行时 LAG 返回 NULL，可以用第三个参数给默认值：`LAG(salary, 1, 0)`。

### FIRST_VALUE / LAST_VALUE / NTH_VALUE

取窗口内第 1 / 最后 / 第 N 行的值。注意 LAST_VALUE 默认窗口帧只到当前行，要取分区真正最后一行得显式写 `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING`。

### 典型场景

- **Top-N 每组**：`ROW_NUMBER() OVER (PARTITION BY 组 ORDER BY 分数 DESC) <= 3`，取每组前三，这是窗口函数最经典的用途；
- **去重取最新**：按业务键分区、按时间倒序编号取 rn=1；
- **占比**：`SUM(v) OVER (PARTITION BY g)` 做分母，当前行值做分子；
- **环比/同比**：LAG 取上期值，算差值或增长率。

## 聚合 vs 窗口：怎么选

| 需求 | 用什么 |
|---|---|
| 只要每组的汇总值 | GROUP BY |
| 要明细 + 组汇总同时展示 | 窗口函数 |
| 每组取 Top-N | 窗口函数 ROW_NUMBER |
| 排名（含并列处理） | 窗口函数 RANK/DENSE_RANK |
| 累计、移动平均、环比 | 窗口函数 + 窗口帧 |
| 5.7 兼容 | 只能用 GROUP BY / 子查询 |

GROUP BY 折叠行，窗口函数保留行——这是最本质的区别。能在 5.7 上跑的项目要慎用窗口函数，8.x 项目则可以放心用，它往往能替掉笨重的子查询和自连接。

## 小结

聚合函数 + GROUP BY 解决"分组汇总"，窗口函数解决"明细带上汇总"和"排名、累计、环比"。8.4 的窗口函数体系完整（排名、聚合、取值三类齐全），是 8.x 相对 5.7 最实用的升级之一。记住三点：GROUP BY 折叠行、OVER 不折叠；RANK 并列跳号、DENSE_RANK 并列不跳、ROW_NUMBER 绝不并列；LAST_VALUE 要显式写全窗口帧。

最后一篇是内置函数速查，把数值、字符串、日期、流程控制、加密、信息函数按类别列成表，方便用时查。
