import { createAddColumnMigration } from '../../utils';

export default createAddColumnMigration(
  'email_batches',
  'helo_reconciled_at',
  { type: 'dateTime', nullable: true },
  { algorithm: 'auto' },
);
