---
title: EXPLAIN 与执行计划：type、key、rows、Extra 与 ANALYZE
section: 索引与查询优化
order: 26
description: 读懂传统表格、JSON 与 TREE 输出，用实测计划验证判断。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）；5.7.44 输出作为对照。EXPLAIN 是看懂优化器选择的第一工具，但要区分两件事：

- EXPLAIN 给出的是**估算计划**，不执行 SQL；
- `EXPLAIN ANALYZE` 真正执行 SQL，返回估算与实际的差异。

后者从 MySQL 8.0.18 开始提供，5.7 没有。

## 四种输出格式

### 传统表格格式

```sql
EXPLAIN SELECT * FROM t_emp WHERE age = 28;
```

8.4.13 与 5.7.44 都给出：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key      key_len  ref    rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ref   idx_age        idx_age  4        const  1     100.00    NULL</code></pre>
</div>

字段含义：

| 字段 | 含义 |
|---|---|
| id | SELECT 标识；相同 id 按顺序执行，越大越先执行 |
| select_type | SIMPLE、PRIMARY、DERIVED、SUBQUERY、UNION 等 |
| table | 访问的表或派生表 |
| partitions | 命中的分区，未分区表为 NULL |
| type | 访问方法，决定大致成本等级 |
| possible_keys | 理论上可用的索引 |
| key | 优化器实际选择的索引 |
| key_len | 使用到的索引字节数 |
| ref | 与索引比较的对象，const 表示常量 |
| rows | 预计需要检查的行数 |
| filtered | 经过条件过滤后剩余行的估计百分比 |
| Extra | 额外信息，常含关键线索 |

![EXPLAIN 字段示意](/imgs/mysql/explain-and-plans/image-20241207231758537.png)

### JSON 格式

```sql
EXPLAIN FORMAT=JSON
SELECT e.name, d.leader
FROM t_emp e JOIN t_dept d ON e.dept = d.dept;
```

8.4.13 输出的关键片段：

```json
{
  "query_block": {
    "select_id": 1,
    "cost_info": { "query_cost": "2.85" },
    "nested_loop": [
      {
        "table": {
          "table_name": "d",
          "access_type": "ALL",
          "rows_examined_per_scan": 3,
          "cost_info": { "query_cost": "0.55" }
        }
      },
      {
        "table": {
          "table_name": "e",
          "access_type": "ref",
          "key": "idx_dept_age",
          "used_key_parts": ["dept"],
          "key_length": "82",
          "rows_examined_per_scan": 2
        }
      }
    ]
  }
}
```

JSON 输出比表格多出成本、使用了哪些索引列等信息。5.7 也支持 `FORMAT=JSON`，但字段名与细节不同；同一条 SQL 在 5.7.44 上的 `query_cost` 是 `7.40`，并且给出了 `using_join_buffer: Block Nested Loop`。

### TREE 格式

8.0.16 起支持：

```sql
EXPLAIN FORMAT=TREE
SELECT * FROM t_emp WHERE age = 28;
```

输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Index lookup on t_emp using idx_age (age=28)  (cost=0.35 rows=1)</code></pre>
</div>

TREE 把计划画成自上而下的执行树，父子关系一目了然。它比表格格式更适合复杂连接与子查询。

### ANALYZE

```sql
EXPLAIN ANALYZE
SELECT e.name, d.leader
FROM t_emp e JOIN t_dept d ON e.dept = d.dept;
```

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Nested loop inner join  (cost=2.85 rows=8) (actual time=0.0298..0.036 rows=8 loops=1)
    -&gt; Table scan on d  (cost=0.55 rows=3) (actual time=0.0091..0.0098 rows=3 loops=1)
    -&gt; Index lookup on e using idx_dept_age (dept=d.dept)
       (cost=0.589 rows=2.67) (actual time=0.00743..0.0081 rows=2.67 loops=3)</code></pre>
</div>

这里要重点看两类差异：

- 估算 rows 与实际 rows；
- `loops` 次数，连接内层节点会按外层行数重复执行。

`cost` 是优化器内部代价单位，不是毫秒；`actual time` 才是实测耗时。

![EXPLAIN 四种输出格式](/imgs/mysql/explain-and-plans/image-20241208142005551.png)

## type：访问方法

从优到劣大致是：

```text
system > const > eq_ref > ref > range > index > ALL
```

| type | 典型场景 |
|---|---|
| system | 表只有一行，const 的特例 |
| const | 主键或唯一索引与常量匹配，最多一行 |
| eq_ref | 连接时前一表的每行对应后表唯一一行 |
| ref | 非唯一索引等值匹配 |
| range | 索引范围扫描，如 BETWEEN、>、LIKE 'A%' |
| index | 扫描整个索引树，通常仍需回表 |
| ALL | 全表扫描 |

目标是让核心查询达到 `ref` 或更好；大结果集分析型查询出现 `ALL` 未必错误，但要知道为什么。

## key 与 key_len

`possible_keys` 是候选，`key` 才是最终选择。候选里没有某索引，不代表该索引无用，可能是统计信息、字符集或条件下推让它不在候选集合里。

`key_len` 能反推复合索引用到了几列。以 `utf8mb4` 为例，一个字符最多 4 字节：

- `age INT` 为 4 字节；
- `name VARCHAR(20)` 为 `20 × 4 + 2 = 82` 字节；
- `idx_name_age` 只用 `name` 时 `key_len = 82`；
- 用满 `(name, age)` 时约为 `82 + 4 = 86`。

本机 ICP 实验中的 `key_len = 86`，说明两列都参与了索引扫描。

## rows 与 filtered

`rows` 是预计扫描行数，`filtered` 是存储引擎返回后再经 Server 层条件过滤的估计比例。

例如：

<div class="run-result">
<p>运行结果</p>
<pre><code>rows=1  filtered=12.50</code></pre>
</div>

表示优化器预计从索引读取 1 行，其中约 12.5% 会通过剩余条件。这两个数字相乘才接近最终输出行数。

当 `rows` 与实际相差一个数量级以上，应怀疑：

- 统计信息过期；
- 数据分布倾斜；
- 条件之间存在相关性；
- 缺少直方图。

## Extra 常见线索

| Extra | 含义 | 关注点 |
|---|---|---|
| Using index | 覆盖索引扫描 | 不需要回表 |
| Using where | Server 层过滤 | 看是否能把条件下推或建索引 |
| Using index condition | ICP 生效 | 索引层先过滤再回表 |
| Using temporary | 使用临时表 | 常见于 GROUP BY、DISTINCT、UNION |
| Using filesort | 额外排序 | 不一定落盘，但排序成本真实存在 |
| Select tables optimized away | 优化器直接得出结果 | 如空表上的 MIN/MAX |
| Impossible WHERE | 条件永假 | 检查 SQL 逻辑 |

`Using filesort` 不意味着一定用了磁盘文件；它表示无法完全靠索引顺序满足排序。小结果集在内存中排序也标记为 filesort。

## SHOW WARNINGS

EXPLAIN 后执行 `SHOW WARNINGS`，可以看到优化器重写后的 SQL：

```sql
EXPLAIN SELECT age FROM t_emp WHERE age = 28;
SHOW WARNINGS;
```

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>Level  Code  Message
Note   1003  /* select#1 */ select `mysql_notes`.`t_emp`.`age` AS `age`
              from `mysql_notes`.`t_emp` where (`mysql_notes`.`t_emp`.`age` = 28)</code></pre>
</div>

5.7.44 的输出类似，但使用反引号与别名展开的细节略有不同。SHOW WARNINGS 对识别常量折叠、视图合并、子查询改写很有帮助。

![SHOW WARNINGS 查看重写 SQL](/imgs/mysql/explain-and-plans/image-20241208145238348.png)

## 一套读计划的顺序

1. 先看连接顺序：TREE 中越靠下的节点越先执行；
2. 再看每张表的 `type` 与 `key`；
3. 检查 `rows`、`filtered` 与实际返回量；
4. 看 Extra 中是否有临时表、filesort、回表；
5. 用 `EXPLAIN ANALYZE` 比较估算与实际；
6. 最后才考虑加索引或改 SQL。

计划只是证据之一。最终判断仍要看真实业务数据量、并发与响应时间。
