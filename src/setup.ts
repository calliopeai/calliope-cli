/**
 * Calliope CLI Setup Wizard
 *
 * Interactive first-run setup for API keys and preferences.
 */

import { input, select, confirm, password } from '@inquirer/prompts';
import * as config from './config.js';
import type { LLMProvider } from './config.js';
import { color as c } from './styles.js';
import { paletteColorize } from './hud/api.js';

const BANNER = `
${paletteColorize(' ██████╗ █████╗ ██╗     ██╗     ██╗ ██████╗ ██████╗ ███████╗', 'primary')}
${paletteColorize('██╔════╝██╔══██╗██║     ██║     ██║██╔═══██╗██╔══██╗██╔════╝', 'primary')}
${paletteColorize('██║     ███████║██║     ██║     ██║██║   ██║██████╔╝█████╗  ', 'primary')}
${paletteColorize('██║     ██╔══██║██║     ██║     ██║██║   ██║██╔═══╝ ██╔══╝  ', 'primary')}
${paletteColorize('╚██████╗██║  ██║███████╗███████╗██║╚██████╔╝██║     ███████╗', 'primary')}
${paletteColorize(' ╚═════╝╚═╝  ╚═╝╚══════╝╚══════╝╚═╝ ╚═════╝ ╚═╝     ╚══════╝', 'primary')}

        ${c('Multi-Model AI Agent CLI', 'dim')}
`;

/**
 * Run the setup wizard
 */
export async function runSetup(force = false): Promise<boolean> {
  // Check if already set up
  if (config.isSetupComplete() && !force) {
    return true;
  }

  console.log(BANNER);
  console.log();
  console.log(c('  Welcome to Calliope!', 'bold'));
  console.log(c('  Let\'s set up your AI providers and preferences.', 'dim'));
  console.log();

  // Check for existing environment variables
  const envProviders: LLMProvider[] = [];
  if (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY) envProviders.push('google');
  if (process.env.OPENAI_API_KEY) envProviders.push('openai');
  if (process.env.XAI_API_KEY) envProviders.push('xai');
  if (process.env.ANTHROPIC_API_KEY) envProviders.push('anthropic');
  if (process.env.OLLAMA_BASE_URL) envProviders.push('ollama');
  if (process.env.BEDROCK_API_KEY || process.env.BEDROCK_BASE_URL) envProviders.push('bedrock');
  if (process.env.CEREBRAS_API_KEY) envProviders.push('cerebras');
  if (process.env.DEEPSEEK_API_KEY) envProviders.push('deepseek');
  if (process.env.FIREWORKS_API_KEY) envProviders.push('fireworks');
  if (process.env.GROQ_API_KEY) envProviders.push('groq');
  if (process.env.HUGGINGFACE_API_KEY) envProviders.push('huggingface');
  if (process.env.MISTRAL_API_KEY) envProviders.push('mistral');
  if (process.env.OPENAI_COMPAT_BASE_URL) envProviders.push('openai-compat');
  if (process.env.OPENROUTER_API_KEY) envProviders.push('openrouter');
  if (process.env.TOGETHER_API_KEY) envProviders.push('together');

  if (envProviders.length > 0) {
    console.log(paletteColorize(`  Found API keys in environment: ${envProviders.join(', ')}`, 'success'));
    console.log();
  }

  // Provider selection
  const providerChoice = await select({
    message: 'Which AI provider would you like to use?',
    choices: [
      { value: 'google', name: 'Google Gemini', description: 'Gemini frontier and fast coding models' },
      { value: 'openai', name: 'OpenAI', description: 'GPT and Codex reasoning models' },
      { value: 'xai', name: 'xAI Grok', description: 'Grok models with tool calling' },
      { value: 'anthropic', name: 'Anthropic Claude', description: 'Claude models' },
      { value: 'ollama', name: 'Ollama (Local)', description: 'Run models locally - no API key needed' },
      { value: 'bedrock', name: 'AWS Bedrock', description: 'AWS Bedrock via gateway/proxy or native IAM' },
      { value: 'cerebras', name: 'Cerebras', description: 'Very fast open model inference' },
      { value: 'deepseek', name: 'DeepSeek', description: 'Reasoning and coding models' },
      { value: 'fireworks', name: 'Fireworks AI', description: 'Fast open source model inference' },
      { value: 'groq', name: 'Groq', description: 'Ultra-fast inference' },
      { value: 'huggingface', name: 'HuggingFace', description: 'Open source model inference' },
      { value: 'mistral', name: 'Mistral AI', description: 'Mistral Large - European AI' },
      { value: 'openai-compat', name: 'Generic OpenAI-compatible server', description: 'Any server with OpenAI API: AnythingLLM, LocalAI, Jan, LM Studio, vLLM' },
      { value: 'openrouter', name: 'OpenRouter', description: 'Access multiple models via one API' },
      { value: 'together', name: 'Together AI', description: 'Open source models (Llama, Mixtral)' },
      { value: 'auto', name: 'Auto (use first available)', description: 'Automatically select based on available keys' },
    ],
    ...(envProviders[0] ? { default: envProviders[0] as any } : {}),
  });

  config.set('defaultProvider', providerChoice as LLMProvider);

  // API Key or Base URL setup (if not in env)
  const needsKey = providerChoice !== 'auto' && !envProviders.includes(providerChoice);

  // Special handling for local endpoints (use base URL, not API key)
  if (providerChoice === 'ollama' && needsKey) {
    console.log();
    console.log(c(`  Ollama runs locally and doesn't need an API key.`, 'dim'));
    const baseUrl = await input({
      message: 'Enter your Ollama base URL:',
      default: 'http://localhost:11434',
    });
    config.setProviderCred('ollama', { baseUrl });
  } else if (providerChoice === 'bedrock' && needsKey) {
    console.log();
    console.log(c(`  AWS Bedrock requires a gateway/proxy with an OpenAI-compatible API.`, 'dim'));
    const baseUrl = await input({
      message: 'Enter your Bedrock gateway/proxy URL:',
      default: 'http://localhost:8080',
    });
    config.setProviderCred('bedrock', { baseUrl });

    const needsApiKey = await confirm({
      message: 'Does your Bedrock gateway require an API key?',
      default: false,
    });
    if (needsApiKey) {
      const apiKey = await password({
        message: 'Enter your Bedrock gateway API key:',
        mask: '*',
      });
      if (apiKey && apiKey.length > 0) {
        config.setProviderCred('bedrock', { apiKey });
      }
    }
  } else if (providerChoice === 'openai-compat' && needsKey) {
    console.log();
    console.log(c('  Any server that speaks the OpenAI chat completions API.', 'dim'));
    console.log(c('  Examples: AnythingLLM (port 3001), LocalAI (8080), Jan (1337), LM Studio (1234), vLLM (8000)', 'dim'));
    const baseUrl = await input({ message: 'Enter base URL:', default: 'http://localhost:1234/v1' });
    config.setProviderCred('openai-compat', { baseUrl });
    const needsApiKey = await confirm({ message: 'Does this server require an API key?', default: false });
    if (needsApiKey) {
      const apiKey = await input({ message: 'Enter API key:' });
      if (apiKey && apiKey.length > 0) {
        config.setProviderCred('openai-compat', { apiKey });
      }
    }
  } else if (needsKey) {
    console.log();
    console.log(c(`  You'll need an API key for ${providerChoice}.`, 'dim'));

    const apiKeyUrls: Record<string, string> = {
      google: 'https://aistudio.google.com/apikey',
      openai: 'https://platform.openai.com/api-keys',
      xai: 'https://console.x.ai/',
      anthropic: 'https://console.anthropic.com/settings/keys',
      cerebras: 'https://cloud.cerebras.ai/',
      deepseek: 'https://platform.deepseek.com/api_keys',
      fireworks: 'https://fireworks.ai/account/api-keys',
      groq: 'https://console.groq.com/keys',
      huggingface: 'https://huggingface.co/settings/tokens',
      mistral: 'https://console.mistral.ai/api-keys',
      openrouter: 'https://openrouter.ai/keys',
      together: 'https://api.together.xyz/settings/api-keys',
    };

    if (apiKeyUrls[providerChoice]) {
      console.log(paletteColorize(`  Get one at: ${apiKeyUrls[providerChoice]}`, 'primary'));
    }
    console.log();

    // Provider-specific key patterns
    const keyPatterns: Record<string, { prefix?: string; minLen: number }> = {
      anthropic: { prefix: 'sk-ant-', minLen: 40 },
      openai: { prefix: 'sk-', minLen: 40 },
      google: { minLen: 30 },
      openrouter: { prefix: 'sk-or-', minLen: 40 },
      together: { minLen: 40 },
      groq: { prefix: 'gsk_', minLen: 40 },
      mistral: { minLen: 30 },
      ai21: { minLen: 30 },
      huggingface: { prefix: 'hf_', minLen: 30 },
    };

    const pattern = keyPatterns[providerChoice] || { minLen: 20 };

    const apiKey = await password({
      message: `Enter your ${providerChoice} API key:`,
      mask: '*',
      validate: (value) => {
        if (!value || value.length < pattern.minLen) {
          return `API key too short (expected ${pattern.minLen}+ characters)`;
        }
        if (pattern.prefix && !value.startsWith(pattern.prefix)) {
          return `${providerChoice} keys usually start with "${pattern.prefix}"`;
        }
        return true;
      },
    });

    // Store the key under the provider's nested credentials.
    config.setProviderCred(providerChoice, { apiKey });
  }

  // Optional: Additional providers
  console.log();
  const addMore = await confirm({
    message: 'Would you like to configure additional AI providers?',
    default: false,
  });

  if (addMore) {
    await configureAdditionalProviders(envProviders);
  }

  // Mark setup complete
  config.markSetupComplete();

  // Summary
  console.log();
  console.log(c('  ─────────────────────────────────────────', 'dim'));
  console.log(paletteColorize('  Setup complete!', 'success'));
  console.log();
  console.log(`  ${c('Provider:', 'dim')} ${paletteColorize(providerChoice, 'primary')}`);
  console.log(`  ${c('Config:', 'dim')} ${c(config.getConfigPath(), 'dim')}`);
  console.log();
  console.log(c('  Type your first message to begin, or /help for commands.', 'dim'));
  console.log(c('  ─────────────────────────────────────────', 'dim'));
  console.log();

  return true;
}

/**
 * Configure additional providers
 */
async function configureAdditionalProviders(existingEnvProviders: string[]): Promise<void> {
  const providers = [
    { id: 'google', name: 'Google Gemini', envKey: 'GOOGLE_API_KEY' },
    { id: 'openai', name: 'OpenAI', envKey: 'OPENAI_API_KEY' },
    { id: 'xai', name: 'xAI Grok', envKey: 'XAI_API_KEY' },
    { id: 'anthropic', name: 'Anthropic Claude', envKey: 'ANTHROPIC_API_KEY' },
    { id: 'cerebras', name: 'Cerebras', envKey: 'CEREBRAS_API_KEY' },
    { id: 'deepseek', name: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY' },
    { id: 'fireworks', name: 'Fireworks AI', envKey: 'FIREWORKS_API_KEY' },
    { id: 'groq', name: 'Groq', envKey: 'GROQ_API_KEY' },
    { id: 'huggingface', name: 'HuggingFace', envKey: 'HUGGINGFACE_API_KEY' },
    { id: 'mistral', name: 'Mistral AI', envKey: 'MISTRAL_API_KEY' },
    { id: 'openrouter', name: 'OpenRouter', envKey: 'OPENROUTER_API_KEY' },
    { id: 'together', name: 'Together AI', envKey: 'TOGETHER_API_KEY' },
  ];

  for (const provider of providers) {
    // Skip if already configured via env or selected as primary
    if (existingEnvProviders.includes(provider.id)) {
      continue;
    }

    const existing = config.getProviderCred(provider.id).apiKey;
    if (existing) {
      continue;
    }

    const configure = await confirm({
      message: `Configure ${provider.name}?`,
      default: false,
    });

    if (configure) {
      const apiKey = await password({
        message: `Enter your ${provider.name} API key:`,
        mask: '*',
      });

      if (apiKey && apiKey.length > 10) {
        config.setProviderCred(provider.id, { apiKey });
        console.log(paletteColorize(`  ✓ ${provider.name} configured`, 'success'));
      }
    }
  }
}

/**
 * Quick reconfigure (for /setup command)
 */
export async function reconfigure(): Promise<void> {
  console.log();
  console.log(paletteColorize('  Reconfiguring Calliope...', 'primary'));
  console.log();

  await runSetup(true);
}

export default runSetup;
