---
title: 变量、流程控制与游标
section: 数据库对象
order: 15
description: 用局部变量、条件、循环与游标写复杂的服务器端逻辑。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

上一篇给出了存储过程与函数的骨架，这一篇填进去真正的"程序逻辑"：变量怎么声明与赋值、遇到错误怎么办、条件与循环怎么写、游标怎么逐行处理数据。掌握这些，才能在 MySQL 内部写出复杂的服务器程序。

## 变量：系统变量与用户变量

MySQL 的变量分两大类：**系统变量**和**用户自定义变量**。

### 系统变量

系统变量由服务器定义，属于服务器层面，定义了当前实例的属性与特征。值要么来自编译默认值，要么来自配置文件（`my.ini`/`my.cnf`）。

系统变量分**全局（GLOBAL）**和**会话（SESSION，也叫 local）**两级：

- 全局变量对所有会话有效，但**不能跨重启**（重启后回到配置文件的值）。
- 会话变量只对当前连接有效，每个连接建立时从全局变量复制一份初始值。
- 有些变量只能全局（如 `max_connections`），有些既能全局又能会话（如 `character_set_client`），有些只能会话（如 `pseudo_thread_id`）。

![系统变量的作用域：每个会话从全局复制初始值](/imgs/mysql/variables-flow-control-and-cursors/image-20220613135809104.png)

查看与修改：

```sql
SHOW GLOBAL VARIABLES;              -- 所有全局变量
SHOW SESSION VARIABLES;             -- 所有会话变量（SHOW VARIABLES 同义）
SHOW GLOBAL VARIABLES LIKE '%conn%';-- 按模式过滤
SELECT @@global.变量名;              -- 查指定全局变量
SELECT @@session.变量名;             -- 查指定会话变量
SELECT @@变量名;                     -- 优先会话，没有则全局

SET @@global.变量名 = 值;            -- 改全局
SET GLOBAL 变量名 = 值;
SET @@session.变量名 = 值;           -- 改会话
SET SESSION 变量名 = 值;
```

本机实测：`max_connections` 是纯全局变量，在会话级别查它会报错——正好印证"有些变量只能全局"：

```sql
SELECT @@global.max_connections AS g, @@session.max_connections AS s;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>ERROR 1238 (HY000): Variable 'max_connections' is a GLOBAL variable</code></pre>
</div>

![查看系统变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215151547068.png)

![查看所有会话变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215151614924.png)

![按模式过滤系统变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215151726795.png)

![过滤会话变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215151745814.png)

![查看指定系统变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215151949232.png)

### 用户变量

用户变量由用户自己定义，以一个 `@` 开头。按作用范围分两种：

- **会话用户变量**：对当前连接会话有效，用 `@变量名` 表示，声明时不用指定类型。
- **局部变量**：只在 `BEGIN...END` 块内有效，用于存储过程/函数，不带 `@`，必须声明类型。

会话用户变量的赋值与查看：

```sql
SET @用户变量 = 值;              -- 或 :=
SET @用户变量 := 值;
SELECT @用户变量 := 表达式 [FROM ...];
SELECT 表达式 INTO @用户变量 [FROM ...];
SELECT @用户变量;                -- 查看
```

![会话用户变量赋值](/imgs/mysql/variables-flow-control-and-cursors/image-20241215152312530.png)

![查看用户变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215152336766.png)

局部变量用 `DECLARE` 定义，必须放在 `BEGIN...END` 的**第一行**：

```sql
DECLARE 变量名 类型 [DEFAULT 值];
```

赋值用 `SET 变量名 = 值`，或用 `SELECT 字段 INTO 变量名 FROM 表` 把查询结果赋进去。

**两者的对比**：

| | 作用域 | 定义位置 | 语法 |
|---|---|---|---|
| 会话用户变量 | 当前会话 | 会话任意处 | 加 `@`，不用指定类型 |
| 局部变量 | 定义它的 BEGIN...END | BEGIN...END 第一句 | 不加 `@`，需指定类型 |

### 全局变量的持久化（SET PERSIST）

`SET GLOBAL` 只临时生效，重启后失效。**MySQL 8.0 新增 `SET PERSIST`**，把全局变量的值写入数据目录下的 `mysqld-auto.cnf`，下次启动自动加载，实现真正持久化。本机实测：

```sql
SET PERSIST max_execution_time = 3000;
SELECT @@global.max_execution_time;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>3000</code></pre>
</div>

数据目录里的 `mysqld-auto.cnf` 内容是：

<div class="run-result">
<p>运行结果</p>
<pre><code>{"Version": 2, "mysql_dynamic_variables": {
  "max_execution_time": {"Value": "3000", ...}}}</code></pre>
</div>

对应的还有 `SET PERSIST_ONLY`（只写文件，不改当前运行值），以及 `RESET PERSIST`（清除持久化设置）。这是 8.0 才有的能力，5.7 只能改配置文件并重启。

![设置全局变量](/imgs/mysql/variables-flow-control-and-cursors/image-20241215152150693.png)

## 定义条件与处理程序

存储过程中，SQL 报错默认会中断整个流程。定义**条件**（给错误码命名）和**处理程序**（指定出错后怎么办），能让程序在遇到警告或错误时继续按既定逻辑走。

### 定义条件

给错误码起个名字，语法：

```sql
DECLARE 错误名 CONDITION FOR 错误码;
-- 错误码可以是数值 MySQL_error_code，或 5 位 SQLSTATE 字符串
DECLARE Field_Not_Be_NULL CONDITION FOR 1048;
DECLARE Field_Not_Be_NULL CONDITION FOR SQLSTATE '23000';
```

### 定义处理程序

```sql
DECLARE 处理方式 HANDLER FOR 错误类型 处理语句;
```

- **处理方式**：`CONTINUE`（出错后继续）、`EXIT`（出错后退出）、`UNDO`（回滚，MySQL 暂不支持）。
- **错误类型**：SQLSTATE 字符串、数值错误码、已定义的条件名，或三类通配——`SQLWARNING`（01 开头）、`NOT FOUND`（02 开头）、`SQLEXCEPTION`（其余）。

几种常见写法：

```sql
DECLARE CONTINUE HANDLER FOR SQLSTATE '42S02' SET @info = 'NO_SUCH_TABLE';
DECLARE CONTINUE HANDLER FOR 1146 SET @info = 'NO_SUCH_TABLE';
DECLARE EXIT HANDLER FOR SQLEXCEPTION SET @info = 'ERROR';
DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = 1;  -- 游标遍历结束常用
```

最后这一行在游标里极为常用：游标 `FETCH` 到末尾会触发 `NOT FOUND`，用处理程序置一个标志变量，循环就知道该结束了。

## 流程控制

程序的流程分顺序、分支、循环三类。MySQL 的流程控制语句只能用于存储程序，分三类：

- 条件判断：`IF`、`CASE`
- 循环：`LOOP`、`WHILE`、`REPEAT`
- 跳转：`LEAVE`、`ITERATE`

### 分支：IF 与 CASE

`IF` 语法：

```sql
IF 表达式1 THEN 操作1
[ELSEIF 表达式2 THEN 操作2] ...
[ELSE 操作N]
END IF;
```

`CASE` 有两种形式——类似 switch 的"表达式匹配"，和类似多重 if 的"条件判断"：

```sql
-- 形式一：值匹配
CASE val
  WHEN 1 THEN SELECT 'one';
  WHEN 2 THEN SELECT 'two';
  ELSE SELECT 'other';
END CASE;

-- 形式二：条件判断
CASE
  WHEN 条件1 THEN 操作1;
  WHEN 条件2 THEN 操作2;
  ELSE 操作N;
END CASE;
```

注意：放在 `BEGIN...END` 里要写 `END CASE`，放在 `SELECT` 后面作为表达式时写 `END` 即可。

### 循环：LOOP、WHILE、REPEAT

三种循环的关键区别是**何时判断条件**：

- **LOOP**：无内置条件的"死循环"，必须靠 `LEAVE` 跳出。
- **WHILE**：先判断条件，为真才执行（可能一次都不执行）。
- **REPEAT**：先执行一次，再判断 `UNTIL` 条件（至少执行一次）。

```sql
-- LOOP：靠 LEAVE 退出
add_loop: LOOP
  SET i = i + 1;
  IF i >= 10 THEN LEAVE add_loop; END IF;
END LOOP add_loop;

-- WHILE：先判断
WHILE i < 10 DO
  SET i = i + 1;
END WHILE;

-- REPEAT：后判断
REPEAT
  SET i = i + 1;
UNTIL i >= 10
END REPEAT;
```

本机实测 WHILE 累加（1+2+3+4+5）：

```sql
CREATE PROCEDURE p_loop_sum(OUT total INT, OUT times INT)
BEGIN
  DECLARE i INT DEFAULT 0;
  DECLARE s INT DEFAULT 0;
  WHILE i < 5 DO
    SET i = i + 1;
    SET s = s + i;
  END WHILE;
  SET total = s;  SET times = i;
END//
CALL p_loop_sum(@total, @times);
SELECT @total AS loop_sum, @times AS loop_times;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>loop_sum  loop_times
15        5</code></pre>
</div>

一个要点：三种循环名都可省略，但**循环里用了 LEAVE 或 ITERATE 就必须加标签名**。

### 跳转：LEAVE 与 ITERATE

- **LEAVE**：跳出循环或 `BEGIN...END` 块，相当于其他语言的 `break`。
- **ITERATE**：重新开始循环，相当于 `continue`。

```sql
my_loop: LOOP
  SET num = num + 1;
  IF num < 10 THEN ITERATE my_loop;
  ELSEIF num > 15 THEN LEAVE my_loop;
  END IF;
  SELECT 'MySQL';   -- 只有 num 在 10~15 时才输出
END LOOP my_loop;
```

## 游标

### 什么是游标

WHERE、HAVING、LIMIT 都能筛记录，但没法像指针一样在结果集里逐条定位并处理。**游标（Cursor）** 就是这样一个能逐条读取结果集的数据结构，它让面向集合的 SQL 有了面向过程的处理能力。游标在 MySQL 中只能用于存储过程和函数。

使用游标有固定的四步，且**声明顺序有讲究**：变量和条件 → 声明游标 → 声明处理程序。

**第一步，声明游标**：

```sql
DECLARE cursor_name CURSOR FOR select_statement;
```

**第二步，打开游标**：`OPEN cursor_name;`（此时 SELECT 结果集送入游标工作区）。

**第三步，取数据**：`FETCH cursor_name INTO var1 [, var2 ...];`

每次 FETCH 读当前行并把指针移到下一行。INTO 后的变量数必须与结果集列数一致，且变量要在声明游标前定义好。

**第四步，关闭游标**：`CLOSE cursor_name;`（释放资源，用完必须关）。

### 游标实战

本机实测一个用游标遍历员工表求和的过程，配合 `NOT FOUND` 处理程序判断遍历结束：

```sql
CREATE PROCEDURE p_cursor_sum(OUT total DECIMAL(10,2), OUT cnt INT)
BEGIN
  DECLARE done INT DEFAULT 0;
  DECLARE sal DECIMAL(10,2);
  DECLARE s DECIMAL(10,2) DEFAULT 0;
  DECLARE c INT DEFAULT 0;
  DECLARE cur CURSOR FOR SELECT salary FROM emp;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = 1;
  OPEN cur;
  read_loop: LOOP
    FETCH cur INTO sal;
    IF done = 1 THEN LEAVE read_loop; END IF;
    SET s = s + sal;  SET c = c + 1;
  END LOOP;
  CLOSE cur;
  SET total = s;  SET cnt = c;
END//
CALL p_cursor_sum(@tsum, @tcnt);
SELECT @tsum AS cursor_sum, @tcnt AS cursor_cnt;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>cursor_sum  cursor_cnt
52000.00    4</code></pre>
</div>

游标把 4 行薪资累加成 52000，`NOT FOUND` 处理程序在遍历结束后把 `done` 置 1，循环随即退出。

### 游标的代价

游标能逐条处理数据，很方便，但也有性能代价：使用过程中会对数据行加锁，并发量大时会影响业务效率；游标在内存中处理，数据量大时消耗系统资源甚至导致内存不足。所以**用完一定要 CLOSE**，能不用游标尽量用面向集合的 SQL 替代。

## 小结

- 系统变量分全局/会话两级，全局不能跨重启；`SET PERSIST`（8.0+）写入 `mysqld-auto.cnf` 实现持久化。
- 用户变量：`@变量` 是会话级、无需声明类型；`DECLARE` 的局部变量只在 BEGIN...END 内有效、必须声明类型且放第一行。
- 条件与处理程序给错误码命名并定义 CONTINUE/EXIT 响应，是让过程"遇错不停"的关键。
- 分支用 IF/CASE；循环 LOOP（死循环靠 LEAVE）、WHILE（先判断）、REPEAT（后判断）；LEAVE 相当于 break，ITERATE 相当于 continue。
- 游标四步：声明 → OPEN → FETCH → CLOSE；配合 `NOT FOUND` 处理程序判断结束，用完务必关闭。

下一篇讲触发器——一种绑定在表 DML 事件上、自动执行的特殊程序。
