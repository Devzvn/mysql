---
title: 账号、角色与认证：caching_sha2_password 与权限模型
section: 运维与调优
order: 47
description: 理解 8.4 的默认认证插件、角色与最小权限实践。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

备份能防数据丢失，权限能防数据被人误碰或恶意拿走。这一篇讲 MySQL 的账号体系：用户怎么认证、权限怎么分配、8.4 在认证插件上做了哪些变化。这些配置直接决定了"谁能连上来、能看什么、能改什么"。

## 用户与权限的基本模型

MySQL 的账号由**用户名 + 主机**共同确定，`'alice'@'localhost'` 和 `'alice'@'%'` 是两个完全不同的账号。主机部分支持通配符，`%` 匹配任意主机。权限验收时会先找最精确的匹配项，所以给账号授权时要写清楚来源主机。

一个连接请求要过两关：

1. **认证**：证明"你是你说的这个人"——靠用户名、主机和密码插件；
2. **授权**：确认"你被允许做这件事"——靠授予的权限。

权限按层级分为全局（`*.*`）、数据库（`db.*`）、表（`db.tbl`）、列、存储过程等级别。可以用 `SHOW GRANTS` 查看某个账号的权限。

创建账号和授权的标准写法（8.4 与 5.7 一致）：

```sql
CREATE USER 'app'@'192.168.1.%' IDENTIFIED BY 'Strong#Pass123';
GRANT SELECT, INSERT ON shop.orders TO 'app'@'192.168.1.%';
SHOW GRANTS FOR 'app'@'192.168.1.%';
```

一个容易踩的坑：从 8.0 起 `GRANT` **不能再隐式创建用户**。`GRANT ... TO 'newuser'` 在 5.7 里会自动建账号，在 8.4 里会报 `ERROR 1410`。必须先 `CREATE USER` 再 `GRANT`。

## 认证插件：8.4 的关键变化

认证插件决定密码怎么存储、怎么校验。这里 8.4 和 5.7 有明显差异。

本机实测，5.7 的默认插件是 `mysql_native_password`：

<div class="run-result">
<p>运行结果（MySQL 5.7.44，端口 3308）</p>
<pre><code>Variable_name                 Value
default_authentication_plugin  mysql_native_password</code></pre>
</div>

而 8.4 中 `default_authentication_plugin` 这个变量**已经被移除**——查询它没有任何输出。取而代之的是 `authentication_policy`：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>Variable_name           Value
authentication_policy  *,,</code></pre>
</div>

8.4 的默认认证插件是 `caching_sha2_password`。本机 `mysql.user` 里所有内置账号都用这个插件：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>user              host        plugin
mysql.infoschema  localhost   caching_sha2_password
mysql.session     localhost   caching_sha2_password
mysql.sys         localhost   caching_sha2_password
root              localhost   caching_sha2_password</code></pre>
</div>

`caching_sha2_password` 相比 `mysql_native_password` 使用 SHA-256 加盐哈希，更安全，并在服务端缓存认证结果提升重复连接的性能。但它对连接有要求：**必须使用 TLS 加密连接，或者使用支持 RSA 密钥对交换的明文连接**。老客户端、老驱动如果不支持这个插件，会报 `Authentication plugin 'caching_sha2_password' cannot be loaded`——这也是从 5.7 迁到 8.x 时最常见的应用连接故障。

`mysql_native_password` 在 8.4 中已被弃用，且**默认禁用**。原稿里那句 `ALTER USER ... IDENTIFIED WITH mysql_native_password` 在 8.4 上会失败，除非启动时显式加了 `mysql_native_password=ON`。新环境不要走回头路，正确做法是把客户端和驱动升级到支持 `caching_sha2_password` 的版本，或者给它配置 TLS。

`authentication_policy` 是 8.0.27 引入的，能按因素配置多重认证，格式是 `factor1,factor2,factor3`，默认值 `*,` 表示第一因素用默认插件、其余未启用。多数场景保持默认即可。

## 角色：把权限打包

角色（Role）是 8.0 引入的特性，5.7 没有。它把一组权限打包成一个具名对象，再授予用户，避免对每个用户重复授权。原稿的"权限管理"是空文件，这里按 8.4 的完整能力补齐。

创建角色、给角色授权、把角色授予用户、设置默认角色，一套流程如下：

```sql
CREATE ROLE 'app_readonly';
GRANT SELECT ON notes_bak.* TO 'app_readonly';
CREATE USER 'alice'@'localhost' IDENTIFIED BY 'Alic3#pass';
GRANT 'app_readonly' TO 'alice'@'localhost';
SET DEFAULT ROLE 'app_readonly' TO 'alice'@'localhost';
```

查看用户的授权：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>Grants for alice@localhost
GRANT USAGE ON *.* TO `alice`@`localhost`
GRANT `app_readonly`@`%` TO `alice`@`localhost`</code></pre>
</div>

这里有两个细节：

- **角色默认不自动激活**。用户连接后若没设默认角色，角色里的权限不生效。`SET DEFAULT ROLE` 让它在登录时自动激活；也可以用 `SET ROLE` 在会话内临时切换。
- `activate_all_roles_on_login` 控制是否激活用户被授予的所有角色，默认是 `OFF`，即只激活默认角色。本机实测：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>Variable_name                  Value
activate_all_roles_on_login    OFF
mandatory_roles</code></pre>
</div>

验证角色权限是否真的生效——用 alice 登录后读取成功、写入被拒：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>mysql&gt; SELECT COUNT(*) AS can_read FROM notes_bak.t_order;
can_read
5
mysql&gt; INSERT INTO notes_bak.t_order(user_id,amount) VALUES(9,9.9);
ERROR 1142 (42000): INSERT command denied to user 'alice'@'localhost' for table 't_order'</code></pre>
</div>

`mandatory_roles` 可以配置"所有用户都必须拥有"的强制角色，适合统一施加审计类权限。`SET PERSIST mandatory_roles = 'audit_role'` 能把配置持久化，重启后仍生效。

## 权限的收回与刷新

```sql
REVOKE INSERT ON shop.orders FROM 'app'@'192.168.1.%';
DROP USER 'app'@'192.168.1.%';
FLUSH PRIVILEGES;
```

`GRANT` / `REVOKE` 会立即生效，通常不需要 `FLUSH PRIVILEGES`。只有直接修改 `mysql.user` 等授权表时，才需要 flush 让权限重载。生产环境尽量用 `GRANT` / `REVOKE`，不要手工改系统表。

## 密码与连接安全

- **密码策略**：8.0 起密码校验插件从 `validate_password` 组件化，本机 8.4 未安装该组件，所以 `SHOW VARIABLES LIKE 'validate_password%'` 返回空。需要强制密码复杂度时要先 `INSTALL COMPONENT 'file://component_validate_password'`。
- **密码过期**：可以设 `ALTER USER 'app'@'%' PASSWORD EXPIRE INTERVAL 90 DAY` 定期轮换。
- **连接加密**：用 `SHOW STATUS LIKE 'Ssl_cipher'` 检查连接是否启用 TLS；要求账号必须走加密连接时用 `ALTER USER ... REQUIRE SSL`。
- **最小权限**：只给账号完成工作所需的最小权限。应用账号不要给 `SUPER`、`FILE`、全局 `DROP`；不同环境用不同账号，方便回收和审计。

有一个和前面复制篇呼应的细节：`REPLICATION SLAVE` 权限名虽然带 "slave"，8.4 并未把它改名为 "replica"——语句术语改了，权限名保持原样。

## 5.7 与 8.4 对照

| 项目 | 5.7 | 8.4 |
|---|---|---|
| 默认认证插件 | `mysql_native_password` | `caching_sha2_password` |
| 默认插件配置变量 | `default_authentication_plugin` | 已移除，改用 `authentication_policy` |
| `mysql_native_password` | 默认启用 | 已弃用且默认禁用 |
| 角色 | 不支持 | 支持 `CREATE ROLE` / `SET DEFAULT ROLE` |
| `GRANT` 隐式建用户 | 支持 | 不支持，必须先 `CREATE USER` |
| 密码校验 | `validate_password` 插件 | `validate_password` 组件，需安装 |

## 小结

- 账号由"用户名 + 主机"共同确定；认证与授权是两道独立的关。
- 8.4 默认 `caching_sha2_password`，`default_authentication_plugin` 变量被 `authentication_policy` 取代，`mysql_native_password` 弃用且默认禁用。老客户端要升级或配 TLS。
- 角色把权限打包管理，但默认不自动激活，要 `SET DEFAULT ROLE` 或调整 `activate_all_roles_on_login`。
- 坚持最小权限、定期轮换密码、加密连接，并用 `GRANT`/`REVOKE` 而非手工改授权表。

下一篇讲监控与调优：怎么把状态变量、Performance Schema 和参数配置连成一条诊断链路，在问题变严重之前发现它。
