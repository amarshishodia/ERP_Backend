const { getPagination, getDateRangeFilter } = require("../../../utils/query");
const { getCompanyId } = require("../../../utils/company");
const prisma = require("../../../utils/prisma");
const { allocateDocumentNumber } = require("../../../utils/documentSeries");

const createSingleQuotation = async (req, res) => {
  try {
    // Get company_id from logged-in user
    const companyId = await getCompanyId(req.auth.sub);
    if (!companyId) {
      return res.status(400).json({ error: "User company_id not found" });
    }
    const companyIdNum = Number(companyId);
    if (!Number.isFinite(companyIdNum)) {
      return res.status(400).json({ error: "Invalid company_id" });
    }

    const alloc = await allocateDocumentNumber({
      company_id: companyIdNum,
      document_type: "quotation",
      series_id: req.body.document_series_id,
      requested_number: req.body.invoiceNumber,
      requested_prefix: req.body.prefix,
    });

    // Check if invoice number is already taken
    const existingQuotation = await prisma.quotationInvoice.findFirst({
      where: {
        company_id: companyIdNum,
        prefix: alloc.prefix,
        invoice_number: alloc.invoice_number,
      },
    });

    if (existingQuotation) {
      return res.status(400).json({ message: 'Invoice number is already taken.' });
    }

    // Step 1: Handle new products (products with ISBN but no product_id)
    const productIdMap = new Map(); // Map ISBN to product_id
    const newProducts = req.body.saleInvoiceProduct.filter(item => item.isbn && !item.product_id);
    
    // Create new products if any
    for (const item of newProducts) {
      if (!item.product_data || !item.product_data.isbn) continue;
      
      const productData = item.product_data;
      
      // Check if product already exists by ISBN (in case of race condition)
      let existingProduct = await prisma.product.findUnique({
        where: { isbn: productData.isbn }
      });
      
      if (existingProduct) {
        productIdMap.set(productData.isbn, existingProduct.id);
        continue;
      }
      
      // Handle publisher - create if doesn't exist
      let publisherId = productData.book_publisher_id;
      if (!publisherId && productData.publisher_name) {
        let publisher = await prisma.book_publisher.findFirst({
          where: { name: productData.publisher_name, company_id: companyId }
        });
        
        if (!publisher) {
          publisher = await prisma.book_publisher.create({
            data: { name: productData.publisher_name, company_id: companyId }
          });
        }
        publisherId = publisher.id;
      }
      
      // Prepare product data (no company_id, no quantity)
      const newProductData = {
        isbn: productData.isbn,
        name: productData.name || "",
        author: productData.author || null,
        sale_price: parseFloat(productData.sale_price) || 0,
        purchase_price: parseFloat(productData.purchase_price) || 0,
        unit_measurement: parseFloat(productData.unit_measurement) || 0,
        unit_type: productData.unit_type || "",
      };
      
      // Connect currency (required field)
      if (productData.product_currency_id) {
        newProductData.product_currency = {
          connect: { id: Number(productData.product_currency_id) }
        };
      }
      
      // Connect publisher if available
      if (publisherId) {
        newProductData.book_publisher = {
          connect: { id: Number(publisherId) }
        };
      }
      
      // Connect category if available
      if (productData.product_category_id) {
        newProductData.product_category = {
          connect: { id: Number(productData.product_category_id) }
        };
      }
      
      // Create the new product
      const createdProduct = await prisma.product.create({
        data: newProductData
      });
      
      // Ensure at least one product_stock ledger row exists for this company/product
      const existingRows = await prisma.product_stock.count({
        where: { product_id: createdProduct.id, company_id: companyId },
      });
      if (existingRows === 0) {
        await prisma.product_stock.create({
          data: {
            product_id: createdProduct.id,
            company_id: companyId,
            quantity: 0,
            transactionDate: new Date(),
          },
        });
      }
      
      productIdMap.set(productData.isbn, createdProduct.id);
    }
    
    // Step 2: Verify products with product_id exist (products are now master)
    const productIds = req.body.saleInvoiceProduct
      .filter(item => item.product_id)
      .map(item => Number(item.product_id));
    
    if (productIds.length > 0) {
      const products = await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true },
      });

      if (products.length !== productIds.length) {
        return res.status(404).json({ error: "Some products not found" });
      }
    }

    // Step 3: Map all products to their IDs
    const processedProducts = req.body.saleInvoiceProduct.map((item) => {
      if (item.product_id) {
        return { ...item, final_product_id: Number(item.product_id) };
      } else if (item.isbn && productIdMap.has(item.isbn)) {
        return { ...item, final_product_id: productIdMap.get(item.isbn) };
      } else {
        throw new Error(`Product not found for ISBN: ${item.isbn || 'N/A'}. Please ensure all products have a valid product_id or ISBN.`);
      }
    });

    // Step 4: Calculate totals
    let totalSalePrice = 0;
    let totalProductDiscount = 0;
    let totalProductQty = 0;

    processedProducts.forEach((item) => {
      totalSalePrice +=
        parseFloat(item.product_sale_price) *
        parseFloat(item.product_quantity) *
        parseFloat(item.product_sale_conversion);

      totalProductDiscount +=
        (parseFloat(item.product_sale_price) *
          parseFloat(item.product_quantity) *
          parseFloat(item.product_sale_conversion) *
          parseFloat(item.product_sale_discount || 0)) /
        100;

      totalProductQty += parseInt(item.product_quantity);
    });

    // Calculate final totals with round off
    const subtotalAfterProductDiscounts = totalSalePrice - totalProductDiscount;
    const additionalDiscount = parseFloat(req.body.discount) || 0;
    const roundOffAmount = parseFloat(req.body.round_off_amount) || 0;
    const roundOffEnabled = req.body.round_off_enabled || false;

    // Convert date
    const date = new Date(req.body.date).toISOString().split("T")[0];

    // Create quotation invoice
    const createdQuotation = await prisma.quotationInvoice.create({
      data: {
        date: new Date(date),
        total_amount: totalSalePrice,
        discount: additionalDiscount,
        total_product_discount: totalProductDiscount,
        total_product_qty: totalProductQty,
        round_off_enabled: roundOffEnabled,
        round_off_amount: roundOffAmount,
        company: {
          connect: { id: companyId },
        },
        customer: {
          connect: {
            id: Number(req.body.customer_id),
          },
        },
        user: {
          connect: {
            id: Number(req.body.user_id),
          },
        },
        note: req.body.note,
        invoice_number: alloc.invoice_number,
        invoice_order_date: req.body.orderDate,
        invoice_order_number: req.body.orderNumber,
        prefix: alloc.prefix,
        quotationInvoiceProduct: {
          create: processedProducts.map((product) => ({
            product: {
              connect: {
                id: product.final_product_id,
              },
            },
            product_quantity: Number(product.product_quantity),
            product_sale_price: parseFloat(product.product_sale_price),
            product_sale_discount: parseFloat(product.product_sale_discount || 0),
            product_sale_currency: product.product_sale_currency,
            product_sale_conversion: parseFloat(
              product.product_sale_conversion
            ),
          })),
        },
      },
    });

    // NO stock changes, NO financial transactions for quotation
    res.json({
      createdQuotation,
    });
  } catch (error) {
    res.status(400).json(error.message);
    console.log(error.message);
  }
};

const getAllQuotation = async (req, res) => {
  try {
    // Get company_id from logged-in user
    const companyId = await getCompanyId(req.auth.sub);
    if (!companyId) {
      return res.status(400).json({ error: "User company_id not found" });
    }

    const { skip, limit } = getPagination(req.query);
    const dateFilter = getDateRangeFilter(req.query);

    const quotations = await prisma.quotationInvoice.findMany({
      where: {
        date: dateFilter,
        company_id: companyId,
        ...(req.query.user ? { user_id: Number(req.query.user) } : {}),
        ...(req.query.customer ? { customer_id: Number(req.query.customer) } : {}),
      },
      include: {
        customer: true,
        user: true,
        quotationInvoiceProduct: {
          include: {
            product: {
              include: {
                book_publisher: true,
                product_currency: true,
              },
            },
          },
        },
      },
      orderBy: [{ date: "desc" }, { id: "desc" }],
      skip: Number(skip),
      take: Number(limit),
    });

    // Return in the same format as sale invoice
    res.json(quotations);
  } catch (error) {
    console.log("getAllQuotation error:", error.message);
    res.status(400).json(error.message);
  }
};

const getSingleQuotation = async (req, res) => {
  try {
    // Get company_id from logged-in user
    const companyId = await getCompanyId(req.auth.sub);
    if (!companyId) {
      return res.status(400).json({ error: "User company_id not found" });
    }

    const quotation = await prisma.quotationInvoice.findFirst({
      where: {
        id: Number(req.params.id),
        company_id: companyId,
      },
      include: {
        customer: true,
        user: true,
        quotationInvoiceProduct: {
          include: {
            product: {
              include: {
                book_publisher: true,
                product_currency: true,
              },
            },
          },
        },
      },
    });

    if (!quotation) {
      return res.status(404).json({ message: "Quotation not found" });
    }

    res.json(quotation);
  } catch (error) {
    res.status(400).json(error.message);
    console.log(error.message);
  }
};

const convertQuotationToSale = async (req, res) => {
  try {
    // Get company_id from logged-in user
    const companyId = await getCompanyId(req.auth.sub);
    if (!companyId) {
      return res.status(400).json({ error: "User company_id not found" });
    }

    const quotationId = Number(req.params.id);
    
    // Get quotation details
    const quotation = await prisma.quotationInvoice.findFirst({
      where: { 
        id: quotationId,
        company_id: companyId,
      },
      include: {
        customer: true,
        user: true,
        quotationInvoiceProduct: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!quotation) {
      return res.status(404).json({ message: "Quotation not found" });
    }

    // Get the next sale invoice number
    const allSales = await prisma.saleInvoice.findMany({
      where: { company_id: companyId },
      orderBy: { invoice_number: 'desc' },
      take: 1,
    });
    
    const nextInvoiceNumber = allSales.length > 0 
      ? allSales[0].invoice_number + 1 
      : 1;

    // Convert quotation to sale
    const quotationProducts = quotation.quotationInvoiceProduct;
    const saleProducts = quotationProducts.map((item) => ({
      product_id: item.product_id,
      product_quantity: item.product_quantity,
      product_sale_price: item.product_sale_price,
      product_sale_discount: item.product_sale_discount,
      product_sale_currency: item.product_sale_currency,
      product_sale_conversion: item.product_sale_conversion,
    }));

    // Calculate totals
    let totalSalePrice = 0;
    let totalProductDiscount = 0;
    let totalProductQty = 0;
    let totalPurchasePrice = 0;

    saleProducts.forEach((item) => {
      totalSalePrice +=
        parseFloat(item.product_sale_price) *
        parseFloat(item.product_quantity) *
        parseFloat(item.product_sale_conversion);

      totalProductDiscount +=
        (parseFloat(item.product_sale_price) *
          parseFloat(item.product_quantity) *
          parseFloat(item.product_sale_conversion) *
          parseFloat(item.product_sale_discount)) /
        100;

      totalProductQty += parseInt(item.product_quantity);
    });

    // Get products for purchase price calculation
    const allProduct = await Promise.all(
      saleProducts.map(async (item) => {
        return await prisma.product.findFirst({
          where: { id: item.product_id },
        });
      })
    );

    saleProducts.forEach((item, index) => {
      totalPurchasePrice += allProduct[index].purchase_price * item.product_quantity;
    });

    const subtotalAfterProductDiscounts = totalSalePrice - totalProductDiscount;
    const additionalDiscount = parseFloat(quotation.discount) || 0;
    const roundOffAmount = parseFloat(quotation.round_off_amount) || 0;
    const roundOffEnabled = quotation.round_off_enabled || false;
    const finalTotal = subtotalAfterProductDiscounts - additionalDiscount + roundOffAmount;
    const paidAmount = parseFloat(req.body.paid_amount) || 0;
    const dueAmount = finalTotal - paidAmount;

    const date = new Date(quotation.date).toISOString().split("T")[0];

    // Create sale invoice
    const createdSale = await prisma.saleInvoice.create({
      data: {
        date: new Date(date),
        total_amount: totalSalePrice,
        discount: additionalDiscount,
        paid_amount: paidAmount,
        total_product_discount: totalProductDiscount,
        total_product_qty: totalProductQty,
        round_off_enabled: roundOffEnabled,
        round_off_amount: roundOffAmount,
        profit: totalSalePrice - totalProductDiscount - additionalDiscount - totalPurchasePrice,
        due_amount: dueAmount,
        company: {
          connect: { id: companyId },
        },
        customer: {
          connect: { id: quotation.customer_id },
        },
        user: {
          connect: { id: quotation.user_id },
        },
        note: quotation.note,
        invoice_number: nextInvoiceNumber,
        invoice_order_date: quotation.invoice_order_date,
        invoice_order_number: quotation.invoice_order_number,
        prefix: quotation.prefix,
        saleInvoiceProduct: {
          create: saleProducts.map((product) => ({
            product: { connect: { id: Number(product.product_id) } },
            product_quantity: Number(product.product_quantity),
            product_sale_price: parseFloat(product.product_sale_price),
            product_sale_discount: parseFloat(product.product_sale_discount),
            product_sale_currency: product.product_sale_currency,
            product_sale_conversion: parseFloat(product.product_sale_conversion),
          })),
        },
      },
    });

    // Create financial transactions
    if (paidAmount > 0) {
      await prisma.transaction.create({
        data: {
          date: new Date(date),
          debit_id: 1,
          credit_id: 8,
          amount: paidAmount,
          particulars: `Cash receive on Sale Invoice #${createdSale.id}`,
          type: "sale",
          related_id: createdSale.id,
          company: {
            connect: { id: companyId },
          },
        },
      });
    }

    if (dueAmount > 0) {
      await prisma.transaction.create({
        data: {
          date: new Date(date),
          debit_id: 4,
          credit_id: 8,
          amount: dueAmount,
          particulars: `Due on Sale Invoice #${createdSale.id}`,
          type: "sale",
          related_id: createdSale.id,
          company: {
            connect: { id: companyId },
          },
        },
      });
    }

    await prisma.transaction.create({
      data: {
        date: new Date(date),
        debit_id: 9,
        credit_id: 3,
        amount: totalPurchasePrice,
        particulars: `Cost of sales on Sale Invoice #${createdSale.id}`,
        type: "sale",
        related_id: createdSale.id,
        company: {
          connect: { id: companyId },
        },
      },
    });

    // Decrease product quantities
    saleProducts.forEach(async (item) => {
      await prisma.product.update({
        where: { id: Number(item.product_id) },
        data: { quantity: { decrement: Number(item.product_quantity) } },
      });
    });

    res.json({
      createdSale,
    });
  } catch (error) {
    res.status(400).json(error.message);
    console.log(error.message);
  }
};

const updateSingleQuotation = async (req, res) => {
  try {
    // Get company_id from logged-in user
    const companyId = await getCompanyId(req.auth.sub);
    if (!companyId) {
      return res.status(400).json({ error: "User company_id not found" });
    }
    const companyIdNum = Number(companyId);
    if (!Number.isFinite(companyIdNum)) {
      return res.status(400).json({ error: "Invalid company_id" });
    }

    // Check if the quotation exists and belongs to the user's company
    const existingQuotation = await prisma.quotationInvoice.findFirst({
      where: {
        id: Number(req.params.id),
        company_id: companyIdNum,
      },
    });

    if (!existingQuotation) {
      return res.status(404).json({ message: 'Quotation not found.' });
    }

    // Allow editing prefix / invoice number (with uniqueness check)
    const nextPrefix =
      req.body.prefix != null && String(req.body.prefix).trim() !== ""
        ? String(req.body.prefix)
        : existingQuotation.prefix;
    const rawNum =
      req.body.invoiceNumber != null && req.body.invoiceNumber !== ""
        ? Number(req.body.invoiceNumber)
        : req.body.invoice_number != null && req.body.invoice_number !== ""
          ? Number(req.body.invoice_number)
          : existingQuotation.invoice_number;
    const nextInvoiceNumber =
      Number.isFinite(rawNum) && rawNum >= 1
        ? Math.floor(rawNum)
        : existingQuotation.invoice_number;

    if (
      nextPrefix !== existingQuotation.prefix ||
      nextInvoiceNumber !== existingQuotation.invoice_number
    ) {
      const duplicate = await prisma.quotationInvoice.findFirst({
        where: {
          company_id: companyIdNum,
          prefix: nextPrefix,
          invoice_number: nextInvoiceNumber,
          NOT: { id: existingQuotation.id },
        },
      });
      if (duplicate) {
        return res.status(400).json({ message: "Invoice number is already taken." });
      }
    }

    // Calculate totals
    let totalSalePrice = 0;
    let totalProductDiscount = 0;
    let totalProductQty = 0;

    req.body.saleInvoiceProduct.forEach((item) => {
      totalSalePrice +=
        parseFloat(item.product_sale_price) *
        parseFloat(item.product_quantity) *
        parseFloat(item.product_sale_conversion);

      totalProductDiscount +=
        (parseFloat(item.product_sale_price) *
          parseFloat(item.product_quantity) *
          parseFloat(item.product_sale_conversion) *
          parseFloat(item.product_sale_discount)) /
        100;

      totalProductQty += parseInt(item.product_quantity);
    });

    // Convert date
    const date = new Date(req.body.date).toISOString().split('T')[0];

    // Calculate final totals with round off
    const roundOffAmount = parseFloat(req.body.round_off_amount) || 0;
    const roundOffEnabled = req.body.round_off_enabled || false;

    // Step 1: Handle new products before update (similar to create)
    const updateProductIdMap = new Map();
    const updateNewProducts = req.body.saleInvoiceProduct.filter(item => item.isbn && !item.product_id);
    
    for (const item of updateNewProducts) {
      if (!item.product_data || !item.product_data.isbn) continue;
      
      const productData = item.product_data;
      
      let existingProduct = await prisma.product.findUnique({
        where: { isbn: productData.isbn }
      });
      
      if (existingProduct) {
        updateProductIdMap.set(productData.isbn, existingProduct.id);
        continue;
      }
      
      let publisherId = productData.book_publisher_id;
      if (!publisherId && productData.publisher_name) {
        let publisher = await prisma.book_publisher.findFirst({
          where: { name: productData.publisher_name, company_id: companyId }
        });
        
        if (!publisher) {
          publisher = await prisma.book_publisher.create({
            data: { name: productData.publisher_name, company_id: companyId }
          });
        }
        publisherId = publisher.id;
      }
      
      const newProductData = {
        isbn: productData.isbn,
        name: productData.name || "",
        author: productData.author || null,
        sale_price: parseFloat(productData.sale_price) || 0,
        purchase_price: parseFloat(productData.purchase_price) || 0,
        unit_measurement: parseFloat(productData.unit_measurement) || 0,
        unit_type: productData.unit_type || "",
      };
      
      if (productData.product_currency_id) {
        newProductData.product_currency = {
          connect: { id: Number(productData.product_currency_id) }
        };
      }
      
      if (publisherId) {
        newProductData.book_publisher = {
          connect: { id: Number(publisherId) }
        };
      }
      
      if (productData.product_category_id) {
        newProductData.product_category = {
          connect: { id: Number(productData.product_category_id) }
        };
      }
      
      const createdProduct = await prisma.product.create({
        data: newProductData
      });
      
      // Ensure at least one product_stock ledger row exists for this company/product
      const existingRows = await prisma.product_stock.count({
        where: { product_id: createdProduct.id, company_id: companyId },
      });
      if (existingRows === 0) {
        await prisma.product_stock.create({
          data: {
            product_id: createdProduct.id,
            company_id: companyId,
            quantity: 0,
            transactionDate: new Date(),
          },
        });
      }
      
      updateProductIdMap.set(productData.isbn, createdProduct.id);
    }
    
    // Step 2: Verify products with product_id exist (products are now master)
    const updateProductIds = req.body.saleInvoiceProduct
      .filter(item => item.product_id)
      .map(item => Number(item.product_id));
    
    if (updateProductIds.length > 0) {
      const updateProducts = await prisma.product.findMany({
        where: { id: { in: updateProductIds } },
        select: { id: true },
      });

      if (updateProducts.length !== updateProductIds.length) {
        return res.status(404).json({ error: "Some products not found" });
      }
    }

    // Step 3: Map all products to their IDs
    const updateProcessedProducts = req.body.saleInvoiceProduct.map((item) => {
      if (item.product_id) {
        return { ...item, final_product_id: Number(item.product_id) };
      } else if (item.isbn && updateProductIdMap.has(item.isbn)) {
        return { ...item, final_product_id: updateProductIdMap.get(item.isbn) };
      } else {
        throw new Error(`Product not found for ISBN: ${item.isbn || 'N/A'}. Please ensure all products have a valid product_id or ISBN.`);
      }
    });

    // Update the quotation invoice (no stock or financial changes)
    const updatedQuotation = await prisma.quotationInvoice.update({
      where: {
        id: Number(req.params.id),
      },
      data: {
        date: new Date(date),
        total_amount: totalSalePrice,
        discount: parseFloat(req.body.discount) || 0,
        total_product_discount: totalProductDiscount,
        total_product_qty: totalProductQty,
        round_off_enabled: roundOffEnabled,
        round_off_amount: roundOffAmount,
        customer: {
          connect: {
            id: Number(req.body.customer_id),
          },
        },
        user: {
          connect: {
            id: Number(req.body.user_id),
          },
        },
        note: req.body.note,
        invoice_number: nextInvoiceNumber,
        invoice_order_date: req.body.orderDate,
        invoice_order_number: req.body.orderNumber,
        prefix: nextPrefix,
        // Update the related products
        quotationInvoiceProduct: {
          deleteMany: {},
          create: updateProcessedProducts.map((product) => ({
            product: {
              connect: {
                id: product.final_product_id,
              },
            },
            product_quantity: Number(product.product_quantity),
            product_sale_price: parseFloat(product.product_sale_price),
            product_sale_discount: parseFloat(product.product_sale_discount || 0),
            product_sale_currency: product.product_sale_currency,
            product_sale_conversion: parseFloat(product.product_sale_conversion),
          })),
        },
      },
      include: {
        customer: true,
        user: true,
        quotationInvoiceProduct: {
          include: {
            product: true,
          },
        },
      },
    });

    res.json({
      updatedQuotation,
    });
  } catch (error) {
    res.status(400).json({ message: error.message });
    console.log(error.message);
  }
};

module.exports = {
  createSingleQuotation,
  getAllQuotation,
  getSingleQuotation,
  convertQuotationToSale,
  updateSingleQuotation,
};

