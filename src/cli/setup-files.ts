import { stringify } from 'yaml';
import { envLines } from '../forge/github/create-app.ts';
import type { CreatedApp } from '../forge/github/create-app.ts';

export const IMAGE = 'vistoaichecker/visto-ai:latest';

const EXAMPLE = 'https://github.com/visto-ai/visto-ai/blob/main/config.example.yml';
const ACCOUNTS = 'npm run accounts -- make --config /config/config.yml --name admin --role admin';

/** What the person typed in the wizard, already checked. */
export interface SetupAnswers {
  publicUrl: string;
  appName: string;
  org: string | null;
  model: string;
  baseUrl: string;
  modelKey: string;
  database: { own: false } | { own: true; url: string };
}

export interface SetupFile { name: string; text: string; secret: boolean }

/** The repository's compose.yaml with the released image and no build; the package does not ship the file itself. */
const COMPOSE = `services:
  db:
    image: postgres:17
    restart: unless-stopped
    environment:
      POSTGRES_DB: visto
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - db-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d visto"]
      interval: 5s
      timeout: 5s
      retries: 10

  app:
    # The released image from Docker Hub. Pin a version (for example :0.6.0) in production.
    image: ${IMAGE}
    restart: unless-stopped
    depends_on:
      db:
        condition: service_healthy
    env_file: .env
    volumes:
      - ./config.local.yml:/config/config.yml:ro
      # - ./extensions:/config/extensions:ro   # extension modules, named in the config as ./extensions/<file>
    ports:
      - "8080:8080"
    stop_grace_period: 660s
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      retries: 5

volumes:
  db-data:
`;

function envText(answers: SetupAnswers, app: CreatedApp, dbPassword: string): string {
  const lines = answers.database.own
    ? [`DATABASE_URL=${answers.database.url}`]
    : [`POSTGRES_PASSWORD=${dbPassword}`, `DATABASE_URL=postgres://postgres:${dbPassword}@db:5432/visto`];
  lines.push(`MODEL_API_KEY=${answers.modelKey}`);
  return lines.join('\n') + '\n' + envLines(app);
}

function configText(answers: SetupAnswers, app: CreatedApp): string {
  const config = {
    app: { id: app.id, privateKey: { env: 'APP_PRIVATE_KEY' }, webhookSecret: { env: 'WEBHOOK_SECRET' } },
    database: { url: { env: 'DATABASE_URL' } },
    model: { baseUrl: answers.baseUrl, apiKey: { env: 'MODEL_API_KEY' }, model: answers.model },
    dryRun: true,
    ui: { publicUrl: answers.publicUrl },
  };
  return `# Every setting is in ${EXAMPLE}\n` + stringify(config);
}

/** The files of the folder to copy to the server; only `.env` holds secrets. */
export function setupFiles(answers: SetupAnswers, app: CreatedApp, dbPassword: string): SetupFile[] {
  const files: SetupFile[] = [];
  if (!answers.database.own) files.push({ name: 'compose.yaml', text: COMPOSE, secret: false });
  files.push({ name: '.env', text: envText(answers, app, dbPassword), secret: true });
  files.push({ name: 'config.local.yml', text: configText(answers, app), secret: false });
  return files;
}

/** The lines printed after the folder is written; never a secret. */
export function nextSteps(answers: SetupAnswers, app: CreatedApp, folder: string): string[] {
  const own = answers.database.own;
  const start = own
    ? `docker run -d --name visto-ai --restart unless-stopped --env-file .env -v "$PWD/config.local.yml:/config/config.yml:ro" -p 8080:8080 ${IMAGE}`
    : 'docker compose up -d --wait';
  const admin = own ? `docker exec visto-ai ${ACCOUNTS}` : `docker compose exec app ${ACCOUNTS}`;
  const steps = [
    `Copy the folder to your server: scp -r ${folder} <user>@<server>:`,
    `On the server, in the folder, start the service: ${start}`,
    `Install the app on your repositories: ${app.htmlUrl}/installations/new`,
    `Create the first admin: ${admin}`,
    `Sign in at ${answers.publicUrl}/ui/ with the one-time password it prints.`,
    'It runs in dry run: nothing is posted until you set dryRun: false in config.local.yml.',
  ];
  if (app.webhookSecret === null) {
    steps.unshift(`GitHub gave no webhook secret: set one on the app's settings page (${app.htmlUrl}), and add the same value to .env as WEBHOOK_SECRET=<the secret>.`);
  }
  return steps;
}
