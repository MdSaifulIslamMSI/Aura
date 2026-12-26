import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetchMock, getAuthHeaderMock } = vi.hoisted(() => ({
    apiFetchMock: vi.fn(),
    getAuthHeaderMock: vi.fn(),
}));

let recommendationApi;
let trackRecommendationEvent;

describe('recommendationApi optional auth requests', () => {
    beforeEach(async () => {
        vi.resetModules();
        window.localStorage.clear();
        apiFetchMock.mockReset();
        getAuthHeaderMock.mockReset();
        apiFetchMock.mockResolvedValue({
            data: {
                recommendations: [],
            },
        });

        vi.doMock('../apiBase', () => ({
            API_BASE_URL: 'https://api.example.test/api',
            apiFetch: apiFetchMock,
        }));
        vi.doMock('./apiUtils', () => ({
            getAuthHeader: getAuthHeaderMock,
        }));

        ({ recommendationApi, trackRecommendationEvent } = await import('./recommendationApi'));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('omits cookies for anonymous optional-auth recommendation calls', async () => {
        getAuthHeaderMock.mockResolvedValue({
            'X-Trusted-Device-Session': 'device-session',
        });

        await recommendationApi.getHomeRecommendations({ limit: 6 });

        expect(apiFetchMock).toHaveBeenCalledWith('/recommendations/home', expect.objectContaining({
            credentials: 'omit',
            headers: {
                'X-Trusted-Device-Session': 'device-session',
            },
            params: expect.objectContaining({
                limit: 6,
                sessionId: expect.any(String),
            }),
        }));
    });

    it('keeps credentials available for bearer-authenticated recommendation calls', async () => {
        getAuthHeaderMock.mockResolvedValue({
            Authorization: 'Bearer fresh-token',
        });

        await recommendationApi.getHomeRecommendations({ limit: 6 });

        expect(apiFetchMock).toHaveBeenCalledWith('/recommendations/home', expect.objectContaining({
            credentials: 'include',
            headers: {
                Authorization: 'Bearer fresh-token',
            },
        }));
    });

    it('omits empty optional fields when tracking category recommendation events', async () => {
        getAuthHeaderMock.mockResolvedValue({});
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal('fetch', fetchMock);

        await trackRecommendationEvent({
            eventType: 'category_click',
            category: 'mobiles',
            sourcePage: 'search',
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.example.test/api/recommendation-events');
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({
            eventType: 'category_click',
            category: 'mobiles',
            sourcePage: 'search',
            metadata: {},
            sessionId: expect.any(String),
        });
        expect(body).not.toHaveProperty('productId');
        expect(body).not.toHaveProperty('searchQuery');
        expect(body).not.toHaveProperty('recommendationSource');
    });

    it('includes product ids when tracking product-scoped recommendation events', async () => {
        getAuthHeaderMock.mockResolvedValue({});
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal('fetch', fetchMock);

        await trackRecommendationEvent({
            eventType: 'product_view',
            product: { id: 785732441 },
            sourcePage: 'product_detail',
        });

        const [, init] = fetchMock.mock.calls[0];
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({
            eventType: 'product_view',
            productId: 785732441,
            sourcePage: 'product_detail',
        });
    });
});
