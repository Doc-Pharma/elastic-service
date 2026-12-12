const { Op } = require('sequelize');
const { sequelize } = require('../src/config/database');
const productHelper = require('../src/helper/productHelper');
const { createBulkOrderInElasticsearch } = require('../src/services/elasticSearchService');
const { logger } = require('../src/utils/logging');

const BATCH_SIZE = 500;

const PRODUCT_TRANSFORMATION_KEYS = [
  'drug_name',
  'name',
  'strength',
  'pack_size',
  'manufacturer',
  'diseases',
  'dp_id',
  'sku_pack_form',
  'sub_category',
  'brand',
  'product_form',
  'transformed_pack_size',
  'global_price',
  'tax_definition',
  'sku_id',
  'is_combo',
];

const buildTransformedPackSize = (product) => {
  if (product.pack_size == null) {
    return null;
  }
  const packSize = String(product.pack_size);
  if (product.product_form == null || product.product_form === '') {
    return packSize.trim();
  }
  return packSize.replace(String(product.product_form), '').trim();
};

const toElasticDocument = (product) => {
  const productData = {};
  for (const key of PRODUCT_TRANSFORMATION_KEYS) {
    productData[key] = key === 'transformed_pack_size'
      ? buildTransformedPackSize(product)
      : product[key];
  }
  return productData;
};

const buildBulkBody = (products) => {
  const indexName = `${process.env.ES_DB}-product`;
  return products.map((product) => [
    JSON.stringify({ index: { _index: indexName, _id: product.id } }),
    JSON.stringify(toElasticDocument(product)),
  ]).flat().join('\n') + '\n';
};

const MISSING_ID_LIST_LIMIT = 100;

const logMissingProductIds = (previousId, currentId) => {
  const start = previousId + 1;
  const end = currentId - 1;
  if (start > end) {
    return 0;
  }

  const count = end - start + 1;
  if (count > MISSING_ID_LIST_LIMIT) {
    logger.info(`Missing product ids: ${start}-${end} (${count})`);
    return count;
  }

  const ids = [];
  for (let id = start; id <= end; id += 1) {
    ids.push(id);
  }
  logger.info(`Missing product ids: ${ids.join(', ')}`);
  return count;
};

const recordBulkItemErrors = (response) => {
  const body = response?.data || {};
  const items = Array.isArray(body.items) ? body.items : [];
  if (!body.errors) {
    return 0;
  }

  let failed = 0;
  for (const item of items) {
    const action = item.index || item.create || item.update;
    if (action?.error) {
      failed += 1;
      logger.error(
        `Failed to index product ${action._id}`,
        action.error
      );
    }
  }
  return failed;
};

const syncProducts = async () => {
  let lastId = 0;
  let indexed = 0;
  let itemErrors = 0;
  let missingIds = 0;

  while (true) {
    const products = await productHelper.findAll({
      query: { id: { [Op.gt]: lastId } },
      sortBy: [['id', 'ASC']],
      page_size: BATCH_SIZE,
    });

    if (products.length === 0) {
      break;
    }

    for (const product of products) {
      const productId = Number(product.id);
      if (lastId > 0 && productId > lastId + 1) {
        missingIds += logMissingProductIds(lastId, productId);
      }
      lastId = productId;
    }

    const response = await createBulkOrderInElasticsearch(buildBulkBody(products));
    const failed = recordBulkItemErrors(response);
    const succeeded = products.length - failed;

    indexed += succeeded;
    itemErrors += failed;

    logger.info(`Indexed ${indexed} products (last id ${lastId})`);
  }

  logger.info(
    `Sync complete. Indexed ${indexed} products. Item errors: ${itemErrors}. Missing product ids: ${missingIds}`
  );
  return itemErrors;
};

const main = async () => {
  const missing = ['ES_BASE_URL', 'ES_DB', 'ES_USERNAME', 'ES_PASSWORD']
    .filter((name) => !process.env[name]);
  if (missing.length > 0) {
    logger.error(`Missing environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  try {
    const itemErrors = await syncProducts();
    await sequelize.close();
    process.exit(itemErrors > 0 ? 1 : 0);
  } catch (error) {
    logger.error('Product sync failed', error.message || error);
    try {
      await sequelize.close();
    } catch (closeError) {
      logger.error('Failed to close database connection', closeError.message || closeError);
    }
    process.exit(1);
  }
};

main();
