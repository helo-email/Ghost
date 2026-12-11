import { createAddIndexMigration } from '../../utils';

export default createAddIndexMigration('automated_email_recipients', ['helo_message_id']);
