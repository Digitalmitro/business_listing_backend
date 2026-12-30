// Seeds the pricing packages (Silver / Gold / Platinum / Diamond) on an EMPTY or test DB.
// It replaces every package (and their ids). The live database already has these packages:
// don't run it there; edit prices and features in Admin → Packages.
require("dotenv").config({ path: require('path').resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const PricingPackage = require('../models/PricingPackage');
const { buildPackages } = require('./pricingPlans.data');

mongoose.connect(process.env.MONGO_URI).then(async () => {
  await PricingPackage.deleteMany({});
  await PricingPackage.insertMany(buildPackages());
  console.log('Pricing packages seeded!');
  process.exit();
});
