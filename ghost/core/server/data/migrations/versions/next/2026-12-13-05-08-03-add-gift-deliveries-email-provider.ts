import { createAddColumnMigration } from '../../utils';

export default createAddColumnMigration(
  'gift_deliveries',
  'email_provider',
  {
    type: 'string',
    maxlength: 50,
    nullable: true,
    validations: { isIn: [['mailgun', 'helo']] },
  },
  { algorithm: 'auto' },
);
