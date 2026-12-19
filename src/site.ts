export interface SectionMeta {
  title: string;
  num: string;
  subtitle: string;
  accent: string;
  accentMuted: string;
  tagClass: string;
}

/** 专栏的站名和分组写在这里，文章放在 src/content/notes。 */
export const site = {
  name: 'MySQL',
  description:
    '一份中文 MySQL 笔记：以 MySQL 8.4 LTS 为基线，从 SQL、存储引擎、索引与事务一路读到复制、备份与调优，并与 5.7 逐项对照。',
  author: 'Devzvn',
  authorRole: '把数据库原理写进能复现的实验里',
  authorUrl: 'https://github.com/Devzvn',
  githubUrl: 'https://github.com/Devzvn/mysql',
  /** 形如 owner/name。填写后，首页显示 Star，笔记页出现「在 GitHub 编辑」。 */
  githubRepo: 'Devzvn/mysql',
  githubLabel: '仓库',
  eyebrow: '博客专栏',
  lead: '从一条 SQL 的落盘路径出发，把索引、执行计划、锁、日志与复制串成可解释、可实测的知识地图。',
  summary:
    '49 篇，按导引、SQL 基础、数据库对象、存储引擎、索引与查询优化、事务与锁、日志与恢复、复制与高可用、运维与调优九组展开。\n基线 MySQL 8.4 LTS，与 MySQL 5.7 的差异单独标注。',
  status: '持续整理 · MySQL 8.4 LTS 基线',
  formats: 'SQL 实测、EXPLAIN 输出、参数对照与事故复盘',
  routeTitle: '建议的阅读顺序',
  routeHint:
    '先读导引建立版本坐标与整体结构，再顺着 SQL、存储引擎、索引与事务读完核心机制，最后进复制、备份与调优。',
  routeFootLabel: '',
  routeFootLink: '',
  directoryTitle: '专栏目录',
  directoryHint: '按九个分组排列，组内顺序即建议的阅读顺序。',
  year: 2026,
  styleSourceName: 'Deep Agents 实战',
  styleSourceUrl: 'https://github.com/datawhalechina/deepagents-in-action',
};

export const sections: SectionMeta[] = [
  {
    title: '导引',
    num: 'I',
    subtitle: '数据库解决什么问题，以及今天该看哪个 MySQL 版本',
    accent: '#1a1a2e',
    accentMuted: 'rgba(26,26,46,0.06)',
    tagClass: 'bg-ink text-white',
  },
  {
    title: 'SQL 基础',
    num: 'II',
    subtitle: '从建表到 SELECT：SQL 的语义、执行顺序与代价',
    accent: '#b8860b',
    accentMuted: 'rgba(184,134,11,0.06)',
    tagClass: 'bg-gold text-white',
  },
  {
    title: '数据库对象',
    num: 'III',
    subtitle: '视图、存储过程、函数与触发器',
    accent: '#2b6cb0',
    accentMuted: 'rgba(43,108,176,0.06)',
    tagClass: 'bg-accent text-white',
  },
  {
    title: '存储引擎',
    num: 'IV',
    subtitle: 'InnoDB 的架构、文件、缓冲池与数据组织',
    accent: '#2f6f4e',
    accentMuted: 'rgba(47,111,78,0.06)',
    tagClass: 'bg-ink text-white',
  },
  {
    title: '索引与查询优化',
    num: 'V',
    subtitle: 'B+ 树、执行计划、优化器与慢查询诊断',
    accent: '#8a4b2f',
    accentMuted: 'rgba(138,75,47,0.06)',
    tagClass: 'bg-ink text-white',
  },
  {
    title: '事务与锁',
    num: 'VI',
    subtitle: 'ACID、MVCC、加锁规则与死锁',
    accent: '#6b4f8a',
    accentMuted: 'rgba(107,79,138,0.06)',
    tagClass: 'bg-ink text-white',
  },
  {
    title: '日志与恢复',
    num: 'VII',
    subtitle: 'Redo、Undo、Binlog 与崩溃恢复',
    accent: '#1f6f78',
    accentMuted: 'rgba(31,111,120,0.06)',
    tagClass: 'bg-accent text-white',
  },
  {
    title: '复制与高可用',
    num: 'VIII',
    subtitle: '主从复制、GTID、高可用与分库分表',
    accent: '#a65f2e',
    accentMuted: 'rgba(166,95,46,0.06)',
    tagClass: 'bg-ink text-white',
  },
  {
    title: '运维与调优',
    num: 'IX',
    subtitle: '备份恢复、账号权限、监控与版本升级',
    accent: '#3f5c8a',
    accentMuted: 'rgba(63,92,138,0.06)',
    tagClass: 'bg-ink text-white',
  },
];

export function sectionMeta(title: string): SectionMeta {
  return (
    sections.find((section) => section.title === title) ?? {
      title,
      num: '·',
      subtitle: '',
      accent: '#1a1a2e',
      accentMuted: 'rgba(26,26,46,0.06)',
      tagClass: 'bg-ink text-white',
    }
  );
}
