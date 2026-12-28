// For `npx hardhat node` + `--network localhost`: deploys everything, funds test wallets,
// seeds a reviewer pool, then keeps running as a stand-in VRF oracle that answers
// randomness requests (the real Chainlink coordinator does this on Base).
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  if (network.name !== "localhost") throw new Error("Run with --network localhost");
  const signers = await ethers.getSigners();
  const [deployer, treasury] = signers;

  const usdc = await (await ethers.deployContract("MockUSDC")).waitForDeployment();
  const vrf = await (await ethers.deployContract("VRFMock")).waitForDeployment();
  const cry = await (await ethers.deployContract("CryToken", [deployer.address, ethers.parseEther("100000000")])).waitForDeployment();
  const escrow = await (
    await ethers.deployContract("CryEscrow", [usdc.target, cry.target, treasury.address, vrf.target, ethers.ZeroHash, 1])
  ).waitForDeployment();
  const block = await ethers.provider.getBlockNumber();

  // Accounts #2..#4: buyer / seller / spare for MetaMask (import their keys from `npx hardhat node` output)
  for (const s of signers.slice(2, 5)) {
    await usdc.mint(s.address, 10_000e6);
    await cry.transfer(s.address, ethers.parseEther("20000"));
  }
  // Accounts #5..#14: reviewers
  for (const s of signers.slice(5, 15)) {
    await cry.transfer(s.address, ethers.parseEther("10000"));
    await cry.connect(s).approve(escrow.target, ethers.MaxUint256);
    await escrow.connect(s).stake(ethers.parseEther("5000"));
    await escrow.connect(s).joinReviewers();
  }

  const out = {
    network: "localhost",
    chainId: 31337,
    escrow: escrow.target,
    usdc: usdc.target,
    cry: cry.target,
    vrfCoordinator: vrf.target,
    treasury: treasury.address,
    deployBlock: block,
  };
  fs.mkdirSync(path.join(__dirname, "../deployments"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "../deployments/localhost.json"), JSON.stringify(out, null, 2) + "\n");
  require("./export-abi.js");
  console.log(out);
  console.log("Buyer/seller test accounts: #2, #3, #4. Reviewers: #5–#14 (import keys into your wallet).");
  console.log("Acting as VRF oracle. Ctrl+C to stop.");

  let next = (await vrf.lastRequestId()) + 1n;
  for (;;) {
    const last = await vrf.lastRequestId();
    while (next <= last) {
      const word = BigInt(ethers.hexlify(ethers.randomBytes(32)));
      await (await vrf.fulfill(next, word)).wait();
      console.log(`fulfilled VRF request ${next}`);
      next++;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
