-- Enable Cron in this dedicated project before applying.
select cron.schedule('assistente-felipe-relay-retention', '* * * * *',
  'select relay_private.prune()');
