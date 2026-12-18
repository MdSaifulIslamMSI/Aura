const {
    ALLOWED_METHODS_HEADER,
    API_PERMISSIONS_POLICY,
    UNSUPPORTED_HTTP_METHODS,
    applyApiPermissionsPolicy,
    blockUnsupportedHttpMethods,
} = require('../middleware/httpHardening');

const createResponse = () => {
    const res = { headers: {}, statusCode: 200, body: undefined };
    res.set = jest.fn((name, value) => {
        res.headers[String(name).toLowerCase()] = value;
        return res;
    });
    res.setHeader = jest.fn((name, value) => {
        res.headers[String(name).toLowerCase()] = value;
        return res;
    });
    res.status = jest.fn((code) => {
        res.statusCode = code;
        return res;
    });
    res.json = jest.fn((payload) => {
        res.body = payload;
        return res;
    });
    return res;
};

describe('httpHardening', () => {
    test.each(UNSUPPORTED_HTTP_METHODS)('rejects unsupported method %s with 405', (method) => {
        const req = { method, requestId: 'req-1', headers: {} };
        const res = createResponse();
        const next = jest.fn();

        blockUnsupportedHttpMethods(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(405);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers.allow).toBe(ALLOWED_METHODS_HEADER);
        expect(res.body).toEqual({
            status: 'error',
            message: 'Method not allowed',
            requestId: 'req-1',
        });
    });

    test('passes supported methods through', () => {
        for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
            const req = { method: method.toLowerCase(), headers: {} };
            const res = createResponse();
            const next = jest.fn();
            blockUnsupportedHttpMethods(req, res, next);
            expect(next).toHaveBeenCalledTimes(1);
            expect(res.status).not.toHaveBeenCalled();
        }
    });

    test('falls back to the x-request-id header on rejected methods', () => {
        const req = { method: 'TRACE', headers: { 'x-request-id': 'header-req-id' } };
        const res = createResponse();
        blockUnsupportedHttpMethods(req, res, jest.fn());
        expect(res.body.requestId).toBe('header-req-id');
    });

    test('applies the shared Permissions-Policy header', () => {
        const res = createResponse();
        const next = jest.fn();
        applyApiPermissionsPolicy({}, res, next);
        expect(res.headers['permissions-policy']).toBe(API_PERMISSIONS_POLICY);
        expect(next).toHaveBeenCalledTimes(1);
    });
});
