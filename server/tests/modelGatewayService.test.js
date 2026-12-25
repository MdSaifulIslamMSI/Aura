jest.mock('../services/ai/geminiGatewayService', () => ({
    checkGeminiHealth: jest.fn(),
    embedText: jest.fn(),
    generateStructuredJson: jest.fn(),
    getGatewayConfig: jest.fn(() => ({ provider: 'gemini', chatModel: 'models/gemma-4-31b-it' })),
    getGeminiHealth: jest.fn(() => ({ provider: 'gemini', healthy: false })),
    warmChatModel: jest.fn(),
}));

jest.mock('../services/ai/ollamaGatewayService', () => ({
    checkOllamaHealth: jest.fn(),
    embedText: jest.fn(),
    generateStructuredJson: jest.fn(),
    getGatewayConfig: jest.fn(() => ({ provider: 'ollama', chatModel: 'phi3:mini' })),
    getOllamaHealth: jest.fn(() => ({ provider: 'ollama', healthy: true })),
    warmChatModel: jest.fn(),
}));

jest.mock('../services/ai/zenGatewayService', () => ({
    checkZenHealth: jest.fn(),
    embedText: jest.fn(),
    generateStructuredJson: jest.fn(),
    getGatewayConfig: jest.fn(() => ({ provider: 'zen', chatModel: 'muse-spark-1.3-contributor-free' })),
    getZenHealth: jest.fn(() => ({ provider: 'zen', healthy: true })),
    warmChatModel: jest.fn(),
}));

describe('modelGatewayService', () => {
    beforeEach(() => {
        jest.resetModules();
        process.env.AI_MODEL_PROVIDER = 'gemini';
        process.env.AI_MODEL_PROVIDER_FALLBACKS = 'ollama';
    });

    afterEach(() => {
        delete process.env.AI_MODEL_PROVIDER;
        delete process.env.AI_MODEL_PROVIDER_FALLBACKS;
    });

    test('resolveGatewayProviders includes configured fallback providers', () => {
        const { resolveGatewayProviders } = require('../services/ai/modelGatewayService');

        expect(resolveGatewayProviders()).toEqual(['gemini', 'ollama']);
    });

    test('getModelGatewayHealth strips provider credentials from health payloads', () => {
        process.env.AI_MODEL_PROVIDER = 'zen';
        process.env.AI_MODEL_PROVIDER_FALLBACKS = '';
        jest.resetModules();
        const zenGateway = require('../services/ai/zenGatewayService');
        zenGateway.getZenHealth.mockReturnValueOnce({
            provider: 'zen',
            healthy: false,
            apiConfigured: true,
            apiKey: 'fixture-gateway-key',
        });

        const { getModelGatewayHealth } = require('../services/ai/modelGatewayService');
        const health = getModelGatewayHealth();

        expect(health.apiKey).toBeUndefined();
        expect(health.apiConfigured).toBe(true);
        expect(JSON.stringify(health)).not.toContain('fixture-gateway-key');
    });

    test('generateStructuredJson falls back to the next provider when the primary fails', async () => {
        const geminiGateway = require('../services/ai/geminiGatewayService');
        const ollamaGateway = require('../services/ai/ollamaGatewayService');
        geminiGateway.generateStructuredJson.mockRejectedValueOnce(new Error('temporary outage'));
        ollamaGateway.generateStructuredJson.mockResolvedValueOnce({
            data: { answer: 'Fallback answer' },
            provider: 'ollama',
            providerModel: 'phi3:mini',
            route: 'GENERAL',
        });

        const { generateStructuredJson } = require('../services/ai/modelGatewayService');
        const result = await generateStructuredJson({ prompt: 'hello' });

        expect(result.provider).toBe('ollama');
        expect(result.providerFallbackUsed).toBe(true);
        expect(result.providerChain).toEqual(['gemini', 'ollama']);
    });

    test('generateStructuredJson can force hosted Gemma without provider fallback', async () => {
        const geminiGateway = require('../services/ai/geminiGatewayService');
        const ollamaGateway = require('../services/ai/ollamaGatewayService');
        geminiGateway.generateStructuredJson.mockRejectedValueOnce(new Error('temporary outage'));

        const { generateStructuredJson } = require('../services/ai/modelGatewayService');

        await expect(generateStructuredJson({
            prompt: 'show me laptops',
            provider: 'gemini',
            disableProviderFallback: true,
        })).rejects.toThrow('temporary outage');

        expect(ollamaGateway.generateStructuredJson).not.toHaveBeenCalled();
    });

    test('zen provider routes generateStructuredJson to the zen gateway', async () => {
        process.env.AI_MODEL_PROVIDER = 'zen';
        process.env.AI_MODEL_PROVIDER_FALLBACKS = '';
        jest.resetModules();
        const zenGateway = require('../services/ai/zenGatewayService');
        const ollamaGateway = require('../services/ai/ollamaGatewayService');
        zenGateway.generateStructuredJson.mockResolvedValueOnce({
            data: { answer: 'Zen answer' },
            provider: 'zen',
            providerModel: 'muse-spark-1.3-contributor-free',
            route: 'GENERAL',
        });

        const { generateStructuredJson, resolveGatewayProviders } = require('../services/ai/modelGatewayService');

        expect(resolveGatewayProviders()).toEqual(['zen']);
        const result = await generateStructuredJson({ prompt: 'hello' });

        expect(result.provider).toBe('zen');
        expect(result.providerFallbackUsed).toBe(false);
        expect(zenGateway.generateStructuredJson).toHaveBeenCalledTimes(1);
        expect(ollamaGateway.generateStructuredJson).not.toHaveBeenCalled();
    });

    test('disabled provider fails fast for budget runtimes without calling hosted or local models', async () => {
        process.env.AI_MODEL_PROVIDER = 'disabled';
        process.env.AI_MODEL_PROVIDER_FALLBACKS = 'ollama,gemini';
        jest.resetModules();
        const geminiGateway = require('../services/ai/geminiGatewayService');
        const ollamaGateway = require('../services/ai/ollamaGatewayService');
        const {
            checkModelGatewayHealth,
            generateStructuredJson,
            getGatewayConfig,
            getModelGatewayHealth,
            resolveGatewayProviders,
        } = require('../services/ai/modelGatewayService');

        expect(resolveGatewayProviders()).toEqual(['disabled']);
        expect(getGatewayConfig()).toMatchObject({
            provider: 'disabled',
            healthy: false,
            apiConfigured: false,
            error: 'model_gateway_disabled',
            capabilities: {
                textInput: false,
                imageInput: false,
                audioInput: false,
                chat: false,
                embeddings: false,
            },
        });
        await expect(generateStructuredJson({ prompt: 'hello' })).rejects.toThrow('model_gateway_disabled');
        await expect(checkModelGatewayHealth()).resolves.toMatchObject({
            provider: 'disabled',
            healthy: false,
            apiConfigured: false,
            error: 'model_gateway_disabled',
            capabilities: {
                textInput: false,
                imageInput: false,
                audioInput: false,
                chat: false,
                embeddings: false,
            },
        });
        expect(getModelGatewayHealth().capabilities).toEqual({
            textInput: false,
            imageInput: false,
            audioInput: false,
            chat: false,
            embeddings: false,
        });
        expect(geminiGateway.generateStructuredJson).not.toHaveBeenCalled();
        expect(ollamaGateway.generateStructuredJson).not.toHaveBeenCalled();
    });
});
