// Fuso horário do processo: Maputo (CAT, +02:00, sem horário de Verão).
// Importado ANTES de tudo em src/index.ts. As colunas `timestamp` (sem fuso) guardam a hora local
// de Maputo e o node-postgres lê-as como hora local do processo; com o fuso do servidor
// (Europe/Berlin, +01:00 no Inverno) as datas de Inverno apareciam com +1h (ex.: 12:00 → 13:00).
// Também torna coerentes o formatDate(new Date()) e os agendamentos do node-cron.
process.env.TZ = 'Africa/Maputo'
