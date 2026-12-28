import fs from 'fs';
import path from 'path';
import { warnIfChatTiersMissing } from './config-validation';

interface AppConfig {
  googleClientId: string;
  jwtSecret: string;
  cryptoKey: string;
  cosmosEndpoint: string;
  cosmosKey: string;
  cosmosDatabase: string;
  storageContainerName: string;
  storageAccountName: string;
  storageAccountKey: string;
  googleMapsApiKey: string;
  /**
   * Base URL of the external receiver that "Upload" on a gallery photo posts to
   * (see POST /api/upload/photo-export). Optional — the action reports itself as
   * unconfigured rather than failing at the network when this is unset.
   */
  photoExportUrl?: string;
  /**
   * Azure AI Speech, for the read-aloud player's Microsoft neural voices.
   * Optional — the player only offers device voices when no key is set.
   */
  speechService?: {
    apiKey?: string;
    /** Azure region the Speech resource lives in (e.g. "westus"). */
    region?: string;
  };
  /**
   * ElevenLabs, for the read-aloud player's premium voices. Optional — they
   * aren't offered when no key is set.
   */
  elevenLabs?: {
    apiKey?: string;
    /** Text-to-speech model; defaults to ELEVEN_MODEL_DEFAULT (services/elevenlabs.ts). */
    model?: string;
  };
  foundry: {
    projectId: string;
    endpoint: string;
    key: string;
    /** Azure OpenAI REST api-version used by every chat client. */
    apiVersion: string;
    embeddingModel: string;
    /**
     * Deployments behind the three selectable chat models: `low` is Luna,
     * `mid` is Terra, `high` is Sol. Which one an AI operation uses is the
     * author's choice (see services/ai-models.ts).
     */
    lowModel: string;
    midModel: string;
    highModel: string;
    imageGenerationEndpoint: string;
    imageGenerationKey: string;
    imageGenerationModel: string;
  };
  /** Google AI Studio (Gemini). Optional — features that use it degrade
   * gracefully when it isn't configured. */
  googleAIStudio?: {
    apiKey?: string;
    model?: string;
    /** Text model used for Google Search-grounded lookups. Must be a model that
     * supports the `google_search` tool; see GEMINI_SEARCH_MODEL_DEFAULT. */
    searchModel?: string;
  };
}

/**
 * Azure OpenAI api-version used when none is configured. The gpt-5.6 family is
 * only exposed from 2025-04-01-preview onward, so this must not be lowered
 * below that while those deployments are in use.
 */
export const FOUNDRY_API_VERSION_DEFAULT = '2025-04-01-preview';

/**
 * Deployment names used when a chat tier is not configured.
 *
 * These are the tiers the app is built around, so they are defaults rather than
 * required settings: an environment that has not been told about them still
 * gets working AI instead of a 404 on every request. Override per environment
 * with FOUNDRY_LOW_MODEL / FOUNDRY_MID_MODEL / FOUNDRY_HIGH_MODEL when the
 * deployments are named differently.
 */
/** Region of the Quill AI Speech resource, used when none is configured. */
export const SPEECH_SERVICE_REGION_DEFAULT = 'eastus';

export const FOUNDRY_CHAT_TIER_DEFAULTS = {
  lowModel: 'gpt-6-luna-2',
  midModel: 'gpt-5.6-terra',
  highModel: 'gpt-6.1-sol',
} as const;

function loadConfig(): AppConfig {
  // QUILL_CONFIG_PATH lets a host that runs the compiled server (the Electron
  // shell) point at the config file, since dist/server has no _private sibling.
  const localPath = process.env['QUILL_CONFIG_PATH'] || path.join(__dirname, '..', '_private', 'config.json');
  if (fs.existsSync(localPath)) {
    const local = JSON.parse(fs.readFileSync(localPath, 'utf-8')) as AppConfig;
    local.foundry.apiVersion ||= FOUNDRY_API_VERSION_DEFAULT;
    local.foundry.lowModel ||= FOUNDRY_CHAT_TIER_DEFAULTS.lowModel;
    local.foundry.midModel ||= FOUNDRY_CHAT_TIER_DEFAULTS.midModel;
    local.foundry.highModel ||= FOUNDRY_CHAT_TIER_DEFAULTS.highModel;
    if (local.speechService) local.speechService.region ||= SPEECH_SERVICE_REGION_DEFAULT;
    return local;
  }

  return {
    googleClientId: process.env['GOOGLE_CLIENT_ID']!,
    jwtSecret: process.env['JWT_SECRET']!,
    cryptoKey: process.env['CRYPTO_KEY']!,
    cosmosEndpoint: process.env['COSMOS_ENDPOINT']!,
    cosmosKey: process.env['COSMOS_KEY']!,
    cosmosDatabase: process.env['COSMOS_DATABASE']!,
    storageContainerName: process.env['STORAGE_CONTAINER_NAME']!,
    storageAccountName: process.env['STORAGE_ACCOUNT_NAME']!,
    storageAccountKey: process.env['STORAGE_ACCOUNT_KEY']!,
    googleMapsApiKey: process.env['GOOGLE_MAPS_API_KEY']!,
    photoExportUrl: process.env['PHOTO_EXPORT_URL'],
    speechService: {
      apiKey: process.env['SPEECH_SERVICE_API_KEY'],
      region: process.env['SPEECH_SERVICE_REGION'] || SPEECH_SERVICE_REGION_DEFAULT,
    },
    elevenLabs: {
      apiKey: process.env['ELEVENLABS_API_KEY'],
      model: process.env['ELEVENLABS_MODEL'],
    },
    foundry: {
      projectId: process.env['FOUNDRY_PROJECT_ID']!,
      endpoint: process.env['FOUNDRY_ENDPOINT']!,
      key: process.env['FOUNDRY_KEY']!,
      apiVersion: process.env['FOUNDRY_API_VERSION'] || FOUNDRY_API_VERSION_DEFAULT,
      embeddingModel: process.env['FOUNDRY_EMBEDDING_MODEL']!,
      lowModel: process.env['FOUNDRY_LOW_MODEL'] || FOUNDRY_CHAT_TIER_DEFAULTS.lowModel,
      midModel: process.env['FOUNDRY_MID_MODEL'] || FOUNDRY_CHAT_TIER_DEFAULTS.midModel,
      highModel: process.env['FOUNDRY_HIGH_MODEL'] || FOUNDRY_CHAT_TIER_DEFAULTS.highModel,
      imageGenerationEndpoint: process.env['FOUNDRY_IMAGE_GENERATION_ENDPOINT']!,
      imageGenerationKey: process.env['FOUNDRY_IMAGE_GENERATION_KEY']!,
      imageGenerationModel: process.env['FOUNDRY_IMAGE_GENERATION_MODEL']!,
    },
    googleAIStudio: {
      apiKey: process.env['GOOGLE_AI_STUDIO_API_KEY'],
      model: process.env['GOOGLE_AI_STUDIO_MODEL'],
      searchModel: process.env['GOOGLE_AI_STUDIO_SEARCH_MODEL'],
    },
  };
}

const config: AppConfig = loadConfig();

warnIfChatTiersMissing(config);

export default config;
