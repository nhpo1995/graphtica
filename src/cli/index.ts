#!/usr/bin/env node
// Bootstrap: install the warning filter before anything imports node:sqlite (static imports are hoisted).
import { installWarningFilter } from './warnings.js';

installWarningFilter();
await import('./main.js');
