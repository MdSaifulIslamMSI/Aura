'use strict';

// Bun's Jest VM exposes Error.stack as a string even when Error.prepareStackTrace
// is overridden, so depd's CallSite introspection throws during module load
// (express, router, http-errors all call `require('depd')(namespace)`).
// Production Bun runs keep the real depd package; this Jest-only shim preserves
// depd's public deprecation API without reading V8 CallSite objects.
// See server/jest.config.js moduleNameMapper.

function containsNamespace(str, namespace) {
    const values = String(str).split(/[ ,]+/);
    const target = String(namespace).toLowerCase();
    return values.some((value) => value && (value === '*' || value.toLowerCase() === target));
}

function isIgnored(namespace) {
    if (process.noDeprecation) return true;
    const env = process.env.NO_DEPRECATION || '';
    return containsNamespace(env, namespace);
}

function isTraced(namespace) {
    const env = process.env.TRACE_DEPRECATION || '';
    return containsNamespace(env, namespace);
}

function emitDeprecation(deprecate, message) {
    if (!message || deprecate._ignored) return;
    const key = String(message);
    if (deprecate._warned[key]) return;
    deprecate._warned[key] = true;

    if (process.listenerCount && process.listenerCount('deprecation') > 0) {
        const error = new Error(`${deprecate._namespace} deprecated ${message}`);
        error.name = 'DeprecationError';
        error.namespace = deprecate._namespace;
        process.emit('deprecation', error);
        return;
    }

    const timestamp = new Date().toUTCString();
    process.stderr.write(`${timestamp} ${deprecate._namespace} deprecated ${message}\n`, 'utf8');
}

function depd(namespace) {
    if (!namespace) {
        throw new TypeError('argument namespace is required');
    }

    function deprecate(message) {
        emitDeprecation(deprecate, message);
    }

    deprecate._namespace = namespace;
    deprecate._warned = Object.create(null);
    deprecate._ignored = isIgnored(namespace);
    deprecate._traced = isTraced(namespace);

    deprecate.function = function wrapFunction(fn, message) {
        if (typeof fn !== 'function') {
            throw new TypeError('argument fn must be a function');
        }
        const wrapped = function wrappedDeprecated(...args) {
            emitDeprecation(deprecate, message);
            return fn.apply(this, args);
        };
        Object.defineProperty(wrapped, 'length', { value: fn.length });
        return wrapped;
    };

    deprecate.property = function wrapProperty(obj, prop, message) {
        if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
            throw new TypeError('argument obj must be object');
        }
        let descriptor = Object.getOwnPropertyDescriptor(obj, prop);
        if (!descriptor) {
            throw new TypeError('must call property on owner object');
        }
        if (!descriptor.configurable) {
            throw new TypeError('property must be configurable');
        }

        if ('value' in descriptor) {
            let value = descriptor.value;
            const writable = descriptor.writable;
            descriptor = {
                configurable: descriptor.configurable,
                enumerable: descriptor.enumerable,
                get() {
                    emitDeprecation(deprecate, message);
                    return value;
                },
                ...(writable ? {
                    set(next) {
                        emitDeprecation(deprecate, message);
                        value = next;
                    },
                } : {}),
            };
        } else {
            const get = descriptor.get;
            const set = descriptor.set;
            if (typeof get === 'function') {
                descriptor.get = function getter(...args) {
                    emitDeprecation(deprecate, message);
                    return get.apply(this, args);
                };
            }
            if (typeof set === 'function') {
                descriptor.set = function setter(...args) {
                    emitDeprecation(deprecate, message);
                    return set.apply(this, args);
                };
            }
        }

        Object.defineProperty(obj, prop, descriptor);
    };

    return deprecate;
}

module.exports = depd;
