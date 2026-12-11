import { combineNonTransactionalMigrations, createAddColumnMigration } from '../../utils';

export default combineNonTransactionalMigrations(
  createAddColumnMigration(
    'email_batches',
    'email_provider',
    {
      type: 'string',
      maxlength: 50,
      nullable: true,
      validations: { isIn: [['mailgun', 'helo']] },
    },
    { algorithm: 'auto' },
  ),
  createAddColumnMigration(
    'email_batches',
    'helo_broadcast_id',
    { type: 'string', maxlength: 36, nullable: true },
    { algorithm: 'auto' },
  ),
  createAddColumnMigration(
    'automated_email_recipients',
    'helo_message_id',
    { type: 'string', maxlength: 36, nullable: true },
    { algorithm: 'auto' },
  ),
);
