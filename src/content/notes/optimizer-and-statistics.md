---
title: 优化器与统计信息：成本模型、直方图与计划稳定性
section: 索引与查询优化
order: 27
description: 从基数估计、直方图与优化器开关解释计划为何改变。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB 优化器，5.7.44 的差异单独标注。优化器不直接比较“索引看起来高级不高级”，而是估算每条候选路径的成本，选它认为最便宜的一条。

## 成本模型

InnoDB 的成本大致分为两类：

- **IO 成本**：读取页的代价；
- **CPU 成本**：比较键值、过滤行、排序等代价。

8.4 的 `EXPLAIN FORMAT=JSON` 会把这些成本展开：

```json
"cost_info": {
  "read_cost": "1.50",
  "eval_cost": "0.80",
  "prefix_cost": "2.85",
  "data_read_per_join": "1K"
}
```

`prefix_cost` 是执行到当前表为止的累计成本。TREE 格式把它压缩成 `(cost=2.85 rows=8)`，本质相同。

成本本身是内部单位，不等于毫秒。它只对**同一个优化器、同一组参数**下的候选计划可比，不能跨版本横向比较绝对值。

### 统计信息来源

优化器主要依赖：

- `SHOW INDEX` 中的 `Cardinality`；
- `information_schema.TABLES` 中的表行数估计；
- 索引密度与页级统计；
- MySQL 8 的直方图；
- `optimizer_switch` 中的开关。

执行：

```sql
ANALYZE TABLE t_emp;
```

会重新采样统计信息。统计信息是采样估计，不是精确值；频繁更新的表上会自然漂移。

![优化器成本与统计信息](/imgs/mysql/explain-and-plans/image-20241207231744759.png)

##  Cardinality 与基数估计

`Cardinality` 表示索引列不同值的估计数量。本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>Key_name       Column_name  Cardinality
PRIMARY        id           8
idx_age        age          8
idx_dept_age   dept         3
idx_dept_age   age          8</code></pre>
</div>

优化器用它估算“某个等值条件会返回多少行”。如果实际数据严重倾斜，单一 Cardinality 不足以描述分布：比如 `dept` 只有 3 个不同值，但 `dev` 可能占 90% 的行。

这就是直方图要解决的问题。

## 直方图

直方图从 MySQL 8.0.18 开始提供，5.7 不支持。8.4.13 可以为列建立等频直方图：

```sql
ANALYZE TABLE t_emp UPDATE HISTOGRAM ON age WITH 4 BUCKETS;
```

输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>Table              Op        Msg_type  Msg_text
mysql_notes.t_emp  histogram status    Histogram statistics created for column 'age'.</code></pre>
</div>

查看直方图：

```sql
SELECT COLUMN_NAME, HISTOGRAM->>'$.buckets' AS buckets
FROM information_schema.COLUMN_STATISTICS
WHERE SCHEMA_NAME='mysql_notes'
  AND TABLE_NAME='t_emp'
  AND COLUMN_NAME='age';
```

本机输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>age  [[24, 26, 0.25, 2], [28, 29, 0.5, 2], [31, 33, 0.75, 2], [35, 42, 1.0, 2]]</code></pre>
</div>

4 个桶中，每个桶覆盖约 25% 的数据，第三个字段是累积频率。优化器据此估计 `age BETWEEN 28 AND 29` 会命中多少行，而不是假设所有值均匀分布。

5.7.44 执行同一条语句直接报语法错误：

<div class="run-result">
<p>运行结果</p>
<pre><code>ERROR 1064 (42000) ... near 'UPDATE HISTOGRAM ON age WITH 4 BUCKETS' at line 1</code></pre>
</div>

删除直方图：

```sql
ANALYZE TABLE t_emp DROP HISTOGRAM ON age;
```

直方图适合索引列之外的过滤列：列上没索引，但查询经常按它过滤时，直方图能帮助优化器决定是否做全表扫描、选择哪个索引作为入口。

## 优化器开关

```sql
SELECT @@optimizer_switch;
```

本机 8.4.13 中几个关键项：

<div class="run-result">
<p>运行结果</p>
<pre><code>index_condition_pushdown=on
mrr=on
mrr_cost_based=on
semijoin=on
derived_merge=on
prefer_ordering_index=on</code></pre>
</div>

| 开关 | 作用 |
|---|---|
| index_condition_pushdown | 是否启用 ICP |
| mrr / mrr_cost_based | 多范围读取及其成本判断 |
| semijoin | 子查询半连接优化 |
| derived_merge | 派生表与视图合并 |
| prefer_ordering_index | 是否偏好能避免排序的索引 |

会话级修改：

```sql
SET SESSION optimizer_switch='derived_merge=off';
```

全局修改会影响之后新建的连接：

```sql
SET GLOBAL optimizer_switch='derived_merge=off';
```

不要为了“修一条 SQL”关闭全局优化。开关影响范围远大于单条语句，第 30 篇会用一个事故说明 derived_merge 的正确处理方式。

## 索引提示与优化器提示

当优化器确实选错，且无法靠统计信息修正时，可以用提示。但提示是“告诉优化器怎么选”，不是强制它一定按某个物理算法执行。

### 索引提示

```sql
SELECT * FROM t_emp USE INDEX (idx_dept_age) WHERE dept='dev';
SELECT * FROM t_emp FORCE INDEX (idx_dept_age) WHERE dept='dev';
SELECT * FROM t_emp IGNORE INDEX (idx_age) WHERE age=28;
```

- `USE INDEX`：给出候选，优化器仍可不选；
- `FORCE INDEX`：更强的偏好；
- `IGNORE INDEX`：排除候选。

### 优化器提示

8.x 支持 hints 注释：

```sql
SELECT /*+ SET_VAR(sort_buffer_size = 1M) */ *
FROM t_emp ORDER BY salary;
```

优化器提示能影响连接顺序、MRR、子查询策略等。使用前后都要用 `EXPLAIN ANALYZE` 验证，不要凭注释本身判断有效。

## 计划为什么会变

同一条 SQL 在几个环境里表现不同，常见原因有：

1. **数据量不同**：小表扫描比回表便宜；
2. **统计信息不同**： Cardinality 漂移导致行数估计变化；
3. **直方图不同**：分布假设改变；
4. **版本不同**：8.0 起支持哈希连接、直方图、CTE 与窗口函数，5.7 没有；
5. **参数不同**：`join_buffer_size`、`sort_buffer_size`、`optimizer_switch`；
6. **缓存状态不同**：Buffer Pool 命中率影响真实耗时，但不改变 EXPLAIN 估算；
7. **数据倾斜**：平均值无法代表某个具体值的选择率。

一个典型对照是第 28 篇的无索引连接：8.4.13 选择 hash join，5.7.44 只能使用 Block Nested Loop。两者成本模型与可选算法都不同。

## 计划稳定性的现实做法

MySQL 没有 Oracle 那种开箱即用的 SQL Plan Baseline。常见做法是：

- 保持统计信息更新节奏稳定；
- 对倾斜列建立合适的直方图；
- 对关键 SQL 建立性能回归测试；
- 使用 8.x 的不可见索引做灰度删除；
- 必要时用索引提示或优化器提示锁定关键路径；
- 升级前在相同数据副本上比对执行计划与耗时。

真正的稳定不是让计划永不改变，而是让改变可被发现、可被解释、可被回滚。

## 小结

- 优化器按成本选择，成本由统计信息与参数共同决定。
- `Cardinality` 是估计值，倾斜分布需要直方图补充。
- 8.x 提供直方图、哈希连接、不可见索引与更多提示，5.7 没有这些能力。
- 全局 `optimizer_switch` 影响范围很大，优先在会话中验证。
- 计划变化要结合数据量、统计、参数与版本一起解释。
