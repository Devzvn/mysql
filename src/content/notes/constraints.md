---
title: 约束与自增：NOT NULL、唯一、主键、外键与 CHECK
section: SQL 基础
order: 6
description: 把业务规则放进表定义，并理解自增在 InnoDB 中的行为。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。约束是把业务规则固化到表定义里的手段——与其指望应用代码处处正确，不如让数据库帮你兜底。这一篇把六类约束逐个讲清，重点标出 8.0 之后的两个重要变化：**CHECK 真正生效**和**自增值持久化**。

## 约束的分类

从不同角度可以给约束分类：

- 按约束列数：单列约束、多列约束（如复合唯一、复合主键）；
- 按定义位置：列级约束（跟在列定义后）、表级约束（单独定义）；
- 按作用：NOT NULL、UNIQUE、PRIMARY KEY、FOREIGN KEY、CHECK、DEFAULT。

约束可以在 `CREATE TABLE` 时加，也可以事后用 `ALTER TABLE` 增删。查看一张表已有的约束，查系统库：

```sql
SELECT * FROM information_schema.TABLE_CONSTRAINTS
WHERE TABLE_SCHEMA='库名' AND TABLE_NAME='表名';
```

本机实测 t_emp 表只有主键约束：

```sql
SELECT CONSTRAINT_NAME, CONSTRAINT_TYPE FROM information_schema.TABLE_CONSTRAINTS
WHERE TABLE_SCHEMA='sqlbasic' AND TABLE_NAME='t_emp';
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+-----------------+-----------------+
| CONSTRAINT_NAME | CONSTRAINT_TYPE |
+-----------------+-----------------+
| PRIMARY         | PRIMARY KEY     |
+-----------------+-----------------+</code></pre>
</div>

## NOT NULL 非空约束

限定某列不允许为 NULL。默认所有类型都允许 NULL，非空约束只能作用在单个列上（不能组合非空）。空字符串 `''` 和 0 都不等于 NULL。

```sql
CREATE TABLE t(a INT NOT NULL, b VARCHAR(20));
ALTER TABLE t MODIFY b VARCHAR(20) NOT NULL;   -- 建表后加
ALTER TABLE t MODIFY b VARCHAR(20);             -- 删除非空
```

建表时常见 `NOT NULL DEFAULT ''` 或 `DEFAULT 0`，目的是不让表里出现 NULL——NULL 只能用 `IS NULL` 比较，参与运算通常返回 NULL，还会影响索引效率。原稿的面试题也提到这点。

## UNIQUE 唯一约束

限制某列（或几列组合）的值不重复。特点：

- 一张表可以有多个唯一约束；
- 唯一约束允许列值为 NULL（而且多个 NULL 不算重复）；
- 不给约束命名时，单列默认用列名，组合默认用第一列列名；
- MySQL 会在唯一约束列上**自动建唯一索引**，删约束要通过删索引完成。

```sql
-- 表级复合唯一：用户名和密码组合不能重复
CREATE TABLE t_user(
  id INT NOT NULL,
  name VARCHAR(25),
  password VARCHAR(16),
  CONSTRAINT uk_name_pwd UNIQUE(name, password)
);
ALTER TABLE t_user DROP INDEX uk_name_pwd;   -- 删唯一约束＝删唯一索引
```

看索引用 `SHOW INDEX FROM t_user`。

## PRIMARY KEY 主键

主键 = 唯一 + 非空，用来唯一标识一行。要点：

- 一张表**最多一个主键**，可以是单列或复合主键；
- 复合主键的每列都不允许 NULL，且组合值不重复；
- 主键名永远是 `PRIMARY`，自己命名也没用；
- 建主键时自动建主键索引，删主键时索引一起删；
- **不要修改主键值**——它是行的唯一标识，改了可能破坏完整性。

```sql
ALTER TABLE t ADD PRIMARY KEY(id);       -- 建表后加主键
ALTER TABLE t DROP PRIMARY KEY;           -- 删主键（无需指定名字，非空仍保留）
```

## AUTO_INCREMENT 自增

自增列让某列的值自动递增，常用于代理主键。规则：

1. 一张表最多一个自增列；
2. 自增列必须是**键列**（主键或唯一键）；
3. 自增列必须是整数类型；
4. 手动插入具体值后，后续从该值+1 继续；插入 0 或 NULL 则按当前最大值+1 自增。

```sql
CREATE TABLE t(id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20));
ALTER TABLE t MODIFY id INT AUTO_INCREMENT;   -- 建表后加
ALTER TABLE t MODIFY id INT;                  -- 删自增
```

### 8.0 起自增值持久化——重要变化

这是原稿专门强调的 8.0 新特性，值得讲透。**5.7 里自增计数器只在内存中维护**，不落盘。如果你插入 id=1,2,3 然后删掉 id=3，计数器停在 3；此时重启 MySQL，计数器被重新初始化为 `max(id)+1=3`，下一条又拿到 3——主键冲突就来了。

**8.0 起计数器写入 redo log 持久化**（第 36 篇讲 redo），每次变化都记下来，重启时按 redo 恢复计数器，不会再回退。这让"删最大行后重启"的场景安全了。两个版本的差异是真实的、有数据字典层面的实现支撑，不是文档修辞。

## FOREIGN KEY 外键

外键限定引用完整性：从表的某列引用主表的主键或唯一键。核心规则：

- 从表外键列必须引用主表的**主键或唯一键**（被引用值必须唯一）；
- 从表外键列与主表被引用列**类型必须一致、逻辑意义一致**，名字可以不同，不一致会报 `ERROR 1005 ... errno 150`；
- 创建时**先建主表再建从表**，删除时**先删从表再删主表**；
- 不指定外键名时系统自动生成（如 `student_ibfk_1`）；
- 建外键时自动建普通索引（索引名＝外键名），**删外键后索引要手动删**。

### 引用行为（约束等级）

| 行为 | 父表 update/delete 时子表怎么做 |
|---|---|
| CASCADE | 同步 update/delete 子表匹配行 |
| SET NULL | 子表匹配列设为 NULL（要求子表列可空） |
| RESTRICT / NO ACTION | 有匹配行就不允许父表操作（默认） |
| SET DEFAULT | 设为默认值，InnoDB 不支持 |

常用组合是 `ON UPDATE CASCADE ON DELETE RESTRICT`。

### 要不要用外键

这是个工程取舍，原稿的问答很实在：

- 建外键：数据库帮你强制引用完整性，但 DDL/DML 都受约束，且有系统开销；
- 不建外键：操作自由，但一致性靠应用层自觉；
- **建不建外键和查询性能无关**。

阿里开发手册的强制条款是"不得使用外键与级联，一切外键概念在应用层解决"——理由是外键级联是强阻塞，在分布式、高并发场景有更新风暴风险，还影响插入速度。单机低并发可以放心用，高并发分布式系统倾向应用层保证。另外注意：**外键不能跨存储引擎**，这也是表引擎不能完全随意选的原因之一。

## CHECK 约束：8.0 真正生效

CHECK 检查字段值是否满足条件（一般是范围）。这是原稿信息明显过时的地方：

> 原稿说"MySQL 不支持 CHECK，或支持但无效果"——那是 **5.7 及更早**的行为。

**8.0.16 起 CHECK 真正生效并被强制执行**。本机两版对照，插入 `age=-5` 到一个带 `CHECK (age >= 0)` 的表：

```sql
CREATE TABLE t_check(id INT PRIMARY KEY, age INT CHECK (age >= 0));
INSERT INTO t_check VALUES(1, 25);
INSERT INTO t_check VALUES(2, -5);
```

MySQL 8.4.13 上，合法行能插入，非法行被拒绝：

<div class="run-result">
<p>运行结果</p>
<pre><code>ERROR 3819 (HY000) at line 1: Check constraint 't_check_chk_1' is violated.</code></pre>
</div>

MySQL 5.7.44 上，CHECK 被解析但忽略，`-5` 能写进去：

```sql
CREATE TABLE t_check(id INT PRIMARY KEY, age INT CHECK (age >= 0));
INSERT INTO t_check VALUES(2, -5);
SELECT * FROM t_check;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+----+-----+
| id | age |
+----+-----+
|  2 |  -5 |
+----+-----+</code></pre>
</div>

8.4 报 3819 拒绝，5.7 静默接受——这正是版本差异的典型。在 8.4 上，CHECK 是可以直接用的完整性工具，不用再像 5.7 时代那样靠触发器模拟。注意原稿里 `gender char check ('男' or '女')` 的写法是错的，正确写法是 `CHECK (gender IN ('男','女'))`。

## DEFAULT 默认值

不显式赋值时用默认值。建表时指定，事后用 `MODIFY` 增删。一个容易踩的坑：**MODIFY 会覆盖未提及的属性**——给某列加 DEFAULT 时，如果它原来有 NOT NULL，MODIFY 语句里必须把 NOT NULL 一起写上，否则非空约束被删掉。反之亦然。

```sql
ALTER TABLE t MODIFY age INT DEFAULT 0 NOT NULL;  -- 加默认值，同时保留非空
```

## 小结

| 约束 | 作用 | 8.4 关键点 |
|---|---|---|
| NOT NULL | 禁止 NULL | NULL 不好比较、影响索引 |
| UNIQUE | 值不重复 | 允许多个 NULL，自动建唯一索引 |
| PRIMARY KEY | 唯一标识行 | 每表一个，名恒为 PRIMARY |
| AUTO_INCREMENT | 自增 | 8.0 起持久化到 redo，重启不回退 |
| FOREIGN KEY | 引用完整性 | 不能跨引擎，高并发场景慎用 |
| CHECK | 值域检查 | **8.0.16 起真正生效**（5.7 忽略） |

约束把规则下沉到数据层，是可靠性的第一道防线。下一篇讲范式与反范式——表该怎么拆才既规范又不牺牲性能。
