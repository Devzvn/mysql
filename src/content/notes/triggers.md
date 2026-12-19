---
title: 触发器：绑定在 DML 上的程序
section: 数据库对象
order: 16
description: 理解触发时机、NEW/OLD 与触发器对事务的影响。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

触发器（Trigger）是 MySQL 5 起支持的特殊存储过程：它绑定在表的 INSERT、UPDATE、DELETE 事件上，当事件发生时自动执行，无需手动调用。常用它来做数据审计、自动填充、冗余字段同步、数据校验。这篇讲清触发时机、NEW/OLD 虚拟表、三类触发器与使用建议。

## 触发器简介

触发器是一种与表关联的特殊存储过程，当表上的特定事件（INSERT、UPDATE、DELETE）发生时自动执行。典型用途：

- 插入一条记录时，自动往审计表写一条日志；
- 插入或更新时校验字段是否符合要求，不满足就拒绝操作；
- 维护冗余字段或派生数据，保证一致性。

创建触发器要给出四条信息：**唯一的名字、关联的表、响应的事件、执行时机（之前/之后）**。

```sql
CREATE TRIGGER 触发器名
{BEFORE | AFTER} {INSERT | UPDATE | DELETE}
ON 表名
FOR EACH ROW
BEGIN
    -- 触发时执行的操作
END;
```

几个基本规则：

- `BEFORE`/`AFTER` 决定在事件前还是事件后执行；
- `FOR EACH ROW` 表示逐行触发（MySQL 只支持行级触发，不支持语句级）；
- **只有普通表支持触发器，视图和临时表都不支持**；
- 触发器失效时：BEFORE 触发器失败，MySQL 不执行请求的操作；BEFORE 触发器或语句本身失败，AFTER 触发器不会执行。

一个 8.4 上的命名细节：`user` 在 MySQL 8.0 起是保留关键字，直接用 `` `user` `` 作表名容易踩坑，本文实测改用 `t_user`。

## NEW 与 OLD 虚拟表

触发器里能访问两张特殊的虚拟表：

- **NEW**：指将要插入的新行（INSERT）或更新后的新值（UPDATE）。BEFORE 触发器里 NEW 的值可以被修改，从而改变实际写入的数据。
- **OLD**：指更新前或删除前的旧行（UPDATE/DELETE）。**OLD 的值全部只读，不能修改。**

不同事件能用哪张表：

| 事件 | NEW | OLD |
|---|---|---|
| INSERT | 可用（BEFORE 时可改） | 不可用 |
| UPDATE | 可用（BEFORE 时可改） | 可用（只读） |
| DELETE | 不可用 | 可用（只读） |

对 `AUTO_INCREMENT` 列，BEFORE INSERT 时 NEW 里是 0，AFTER INSERT 时才是新生成的值——要拿自增 ID 得用 AFTER。

## INSERT 触发器

INSERT 触发器在 INSERT 前后执行，除了 INSERT 语句，`LOAD DATA` 和 `REPLACE` 也会触发它。

### 案例一：AFTER INSERT 写审计日志

建一张用户表和一张日志表，插入用户时自动写日志。本机实测：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE TABLE t_user(id INT PRIMARY KEY, name VARCHAR(30), age INT);
CREATE TABLE t_user_log(id INT PRIMARY KEY, action VARCHAR(20), info VARCHAR(50));
DELIMITER //
CREATE TRIGGER trg_user_ai AFTER INSERT ON t_user FOR EACH ROW
BEGIN
  INSERT INTO t_user_log VALUES(NEW.id, 'INSERT',
    CONCAT('name=', NEW.name, ',age=', NEW.age));
END//
DELIMITER ;
INSERT INTO t_user VALUES(1,'alice',25);
SELECT * FROM t_user_log;
id  action  info
1   INSERT  name=alice,age=25</code></pre>
</div>

NEW 虚拟表拿到了刚插入的 `id`、`name`、`age`，写进了日志表。

![创建 INSERT 触发器](/imgs/mysql/triggers/image-20241207193632842.png)

![插入数据并查看触发结果](/imgs/mysql/triggers/image-20241207194313131.png)

### 案例二：BEFORE INSERT 修改新值

BEFORE INSERT 里可以改 NEW，从而改变即将写入的数据。原稿演示把插入数据的年龄改成 20；对应到本机：

```sql
CREATE TRIGGER trg_user_bi BEFORE INSERT ON t_user FOR EACH ROW
BEGIN
  SET NEW.age = 20;
END;
```

![BEFORE INSERT 修改 NEW 值](/imgs/mysql/triggers/image-20241207194713826.png)

![插入后年龄被改写](/imgs/mysql/triggers/image-20241207194804693.png)

## UPDATE 触发器

UPDATE 触发器里 NEW 是新值、OLD 是旧值。BEFORE UPDATE 时可改 NEW（改即将写入的值），**OLD 只读**。

一个限制：如果触发器要对触发表自身做更新，只能用 BEFORE 类型——AFTER 类型不允许再改触发表，否则会循环触发。

原稿的案例是"更新时保持年龄不变"：在 BEFORE UPDATE 里把 NEW.age 设回 OLD.age。本机实测这个效果：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE TRIGGER trg_user_bu BEFORE UPDATE ON t_user FOR EACH ROW
BEGIN
  SET NEW.age = OLD.age;
END//
UPDATE t_user SET name='alice2', age=99 WHERE id=1;
SELECT * FROM t_user;
id  name    age
1   alice2  25      -- 更新写了 age=99，但被触发器改回原值 25</code></pre>
</div>

虽然 UPDATE 语句写了 `age=99`，但因为 BEFORE 触发器把它改回了 OLD.age，最终年龄保持 25。

![创建 UPDATE 触发器](/imgs/mysql/triggers/image-20241207195342822.png)

![更新后年龄保持不变](/imgs/mysql/triggers/image-20241207195619210.png)

## DELETE 触发器

DELETE 触发器里只能用 OLD（被删除的行），且 OLD 只读。除了 DELETE 语句，REPLACE 在"删旧插新"时也会触发 DELETE 触发器。

原稿案例：删除用户时，同步删除日志表里对应 id 的记录，保持两表一致：

```sql
CREATE TRIGGER trg_user_ad AFTER DELETE ON t_user FOR EACH ROW
BEGIN
  DELETE FROM t_user_log WHERE id = OLD.id;
END;
```

![创建 DELETE 触发器](/imgs/mysql/triggers/image-20241207195824334.png)

![删除时同步删除日志](/imgs/mysql/triggers/image-20241207195841336.png)

## 查看与删除触发器

查看用 `SHOW TRIGGERS`，或查 `information_schema.TRIGGERS`：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SELECT TRIGGER_NAME,EVENT_MANIPULATION,ACTION_TIMING,EVENT_OBJECT_TABLE
FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='obj_lab';
TRIGGER_NAME   EVENT_MANIPULATION  ACTION_TIMING  EVENT_OBJECT_TABLE
trg_user_ai    INSERT              AFTER          t_user
trg_user_bu    UPDATE              BEFORE         t_user</code></pre>
</div>

删除用 `DROP TRIGGER`：

```sql
DROP TRIGGER [IF EXISTS] 触发器名;
```

**触发器不能更新或覆盖**——要修改一个触发器，必须先删除再重建。

![SHOW TRIGGERS](/imgs/mysql/triggers/image-20241207200017475.png)

![查询 information_schema.TRIGGERS](/imgs/mysql/triggers/image-20241207200054121.png)

![查看所有触发器](/imgs/mysql/triggers/image-20241207200121578.png)

![删除触发器](/imgs/mysql/triggers/image-20241207200232782.png)

## 版本差异：一个表一个事件多个触发器

原稿说"每个表每个事件每次只允许一个触发器，每个表最多 6 个触发器"。这条规则在 **MySQL 8.0.19 起被放宽**：同一张表、同一事件、同一时机可以建多个触发器，按 `ACTION_ORDER` 顺序执行。本机 8.4 实测，为 `t_user` 的 INSERT 事件建第二个 AFTER 触发器：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>CREATE TRIGGER trg_user_ai2 AFTER INSERT ON t_user FOR EACH ROW
BEGIN
  INSERT INTO t_user_log VALUES(NEW.id+1000, 'INSERT2', NEW.name);
END//
SELECT TRIGGER_NAME, ACTION_ORDER FROM information_schema.TRIGGERS
WHERE EVENT_MANIPULATION='INSERT';
TRIGGER_NAME   ACTION_ORDER
trg_user_ai    1
trg_user_ai2   2</code></pre>
</div>

两个 AFTER INSERT 触发器按 `ACTION_ORDER` 1、2 依次执行。5.7 下第二个同名时机触发器会报 "there can be only one trigger" 错误。写跨版本兼容代码时别依赖这个特性。

## 触发器使用建议

1. 创建触发器可能需要特殊权限，但触发器的执行是自动的：只要 INSERT/UPDATE/DELETE 能执行，相关触发器就会执行。
2. 适合用触发器保证数据一致性（大小写、格式、冗余字段）——它是透明、与应用无关的，总会执行。
3. **MySQL 触发器中不支持 CALL 语句**——不能从触发器内调用存储过程，需要的逻辑得直接写在触发器里。
4. 触发器隐式参与触发它的语句所在的事务：触发器内出错会导致整条 DML 回滚。因此触发器里要做的事要轻量、可靠，避免长耗时逻辑拖慢主 DML。
5. 触发器是"看不见的逻辑"，容易被开发者忽略。滥用会让数据变更的行为难以追踪，建议用在审计、派生字段这类明确的场景，并写清文档。

## 小结

- 触发器绑定表的 INSERT/UPDATE/DELETE，自动执行；只有普通表支持，视图和临时表不支持。
- BEFORE/AFTER 决定时机，FOR EACH ROW 逐行触发；NEW 是新行（BEFORE 可改），OLD 是旧行（只读）。
- INSERT 可用 NEW、DELETE 可用 OLD、UPDATE 两者都用；改触发表自身只能用 BEFORE。
- 用 `SHOW TRIGGERS` 或 `information_schema.TRIGGERS` 查看；`DROP TRIGGER` 删除，改触发器必须先删后建。
- 8.0.19+ 支持同表同事件多个触发器（按 ACTION_ORDER 执行），5.7 不允许；触发器不支持 CALL，且隐式参与主语句事务。

至此，数据库对象组四篇完成，MySQL 专栏 9 组 49 篇全部写完。
