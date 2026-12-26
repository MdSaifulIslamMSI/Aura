'use strict';

// Catalog browsing defaults to relevance. For Mobiles, real devices (phones,
// smartwatches, wearables) must outrank the accessory long tail even when an
// accessory has far more ratings (e.g. a car phone mount with 85k ratings).
const MOBILE_DEVICE_SUBCATEGORY_PATTERN = /^(cell phones|smartwatches|wearable technology)( >|$)/i;

const normalizeText = (value) => String(value === undefined || value === null ? '' : value).trim();

const isMobileDeviceSubcategory = (subCategory) => MOBILE_DEVICE_SUBCATEGORY_PATTERN.test(normalizeText(subCategory));

const resolveRelevanceTier = ({ category = '', subCategory = '' } = {}) => {
    if (normalizeText(category).toLowerCase() !== 'mobiles') return 0;
    return isMobileDeviceSubcategory(subCategory) ? 1 : 0;
};

module.exports = {
    isMobileDeviceSubcategory,
    resolveRelevanceTier,
};
