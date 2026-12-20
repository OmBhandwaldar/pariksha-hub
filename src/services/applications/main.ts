import { startService } from '../../shared/service.ts';
import { routes } from './api.ts';

await startService('applications', { routes });
