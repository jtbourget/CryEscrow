// Deploy Cry Escrow.
//
//   Local:        npx hardhat run scripts/deploy.js
//   Base Sepolia: npx hardhat run scripts/deploy.js --network baseSepolia
//   Base:         npx hardhat run scripts/deploy.js --network base
//
// Required on live networks (see .env.example and docs/LAUNCH.md):
//   DEPLOYER_KEY, VRF_COORDINATOR, VRF_KEY_HASH, VRF_SUB_ID, TREASURY
// Required on Base mainnet: OWNER (timelock / multisig), GUARDIAN (pause-only key or multisig)
// Optional: USDC_ADDRESS (defaults to Circle's USDC for the chain), CRY_ADDRESS (reuse a token)
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

// Circle's native USDC. Verified on-chain below (symbol + decimals) before use.
const USDC = {
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia
};

function need(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}. See contracts/.env.example`);
  return v;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  const local = network.name === "hardhat" || network.name === "localhost";
  const mainnet = chainId === 8453n;
  console.log(`Network ${network.name} (${chainId}), deployer ${deployer.address}`);

  let usdcAddr, vrfAddr, keyHash, subId, treasury;
  if (local) {
    usdcAddr = (await (await ethers.deployContract("MockUSDC")).waitForDeployment()).target;
    vrfAddr = (await (await ethers.deployContract("VRFMock")).waitForDeployment()).target;
    keyHash = ethers.ZeroHash;
    subId = 1n;
    treasury = process.env.TREASURY || deployer.address;
  } else {
    usdcAddr = process.env.USDC_ADDRESS || USDC[Number(chainId)];
    vrfAddr = need("VRF_COORDINATOR");
    keyHash = need("VRF_KEY_HASH");
    subId = BigInt(need("VRF_SUB_ID"));
    treasury = need("TREASURY");
  }

  if (mainnet) {
    for (const k of ["OWNER", "GUARDIAN"]) need(k);
    if ([treasury, process.env.OWNER].some((a) => a.toLowerCase() === deployer.address.toLowerCase())) {
      throw new Error("On mainnet TREASURY and OWNER must be multisig/timelock addresses, not the deployer key.");
    }
    if (process.env.I_HAVE_AN_AUDIT !== "yes") {
      throw new Error("Refusing mainnet deploy: set I_HAVE_AN_AUDIT=yes once an external audit of this exact commit is done.");
    }
  }

  // Sanity-check USDC so a typo can't point the escrow at the wrong token.
  const usdc = await ethers.getContractAt("IERC20Metadata", usdcAddr);
  const [sym, dec] = [await usdc.symbol(), await usdc.decimals()];
  if (!sym.toUpperCase().includes("USDC") || dec !== 6n) throw new Error(`USDC_ADDRESS looks wrong: ${sym}/${dec}`);

  let cryAddr = process.env.CRY_ADDRESS;
  if (!cryAddr) {
    const supply = ethers.parseEther(process.env.CRY_SUPPLY || "100000000");
    const cry = await ethers.deployContract("CryToken", [treasury, supply]);
    await cry.waitForDeployment();
    cryAddr = cry.target;
  }

  const escrow = await ethers.deployContract("CryEscrow", [usdcAddr, cryAddr, treasury, vrfAddr, keyHash, subId]);
  await escrow.waitForDeployment();
  const receipt = await escrow.deploymentTransaction().wait();

  if (process.env.GUARDIAN) await (await escrow.setGuardian(process.env.GUARDIAN)).wait();
  if (process.env.OWNER) await (await escrow.transferOwnership(process.env.OWNER)).wait();

  const out = {
    network: network.name,
    chainId: Number(chainId),
    escrow: escrow.target,
    usdc: usdcAddr,
    cry: cryAddr,
    vrfCoordinator: vrfAddr,
    treasury,
    guardian: process.env.GUARDIAN || null,
    pendingOwner: process.env.OWNER || null,
    deployBlock: receipt.blockNumber,
    deployedAt: new Date().toISOString(),
  };
  if (network.name !== "hardhat") {
    // the in-process network disappears when the script exits, so there's nothing to record
    const dir = path.join(__dirname, "..", "deployments");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${network.name}.json`), JSON.stringify(out, null, 2) + "\n");
  }
  console.log(JSON.stringify(out, null, 2));

  if (!local) {
    console.log(`
Next steps:
  1. Add ${escrow.target} as a consumer on VRF subscription ${subId} (vrf.chain.link) and fund it.
  2. Verify source:  npx hardhat verify --network ${network.name} ${escrow.target} ${usdcAddr} ${cryAddr} ${treasury} ${vrfAddr} ${keyHash} ${subId}
  3. ${process.env.OWNER ? `From ${process.env.OWNER}, call acceptOwnership() on the escrow.` : "Transfer ownership to a timelocked multisig before real users arrive."}
  4. Run: npm run export-abi  (copies ABI + addresses into web/)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
