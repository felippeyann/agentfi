// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {CommonBase} from "forge-std/Base.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {InvoiceMandate, ITUSD8} from "invoice-mandate/InvoiceMandate.sol";
import {LocalTestUSD8} from "invoice-mandate/LocalTestUSD8.sol";
import {IdentityRegistryUpgradeable} from "erc8004/IdentityRegistryUpgradeable.sol";
import {ReputationRegistryUpgradeable} from "erc8004/ReputationRegistryUpgradeable.sol";
import {Deploy8004} from "../../src/Deploy8004.sol";
import {SettledInvoiceFeedback, IInvoiceMandateView, IERC8004Reputation} from "../../src/SettledInvoiceFeedback.sol";

/// @dev Settles invoices, rotates the mandate's vendor / payee, and tries to rate the agent as the operator, the
///      payees (one of them is the agent's own identity owner), a stranger and the agent itself; revokes entries as
///      the rater or someone else. An independent model says which rating must go through.
contract FeedbackHandler is CommonBase, StdCheats, StdUtils {
    InvoiceMandate internal immutable vault;
    SettledInvoiceFeedback internal immutable adapter;
    uint256 internal immutable agentId;
    address internal immutable agent;
    address internal immutable operator;
    address internal immutable identityOwner;
    address internal immutable stranger;
    address[3] internal _payees;
    bytes32[2] internal _vendors = [bytes32("vendor-1"), bytes32("vendor-2")];

    struct Entry {
        address rater;
        SettledInvoiceFeedback.Role role;
        bytes32 key;
    }

    Entry[] internal _entries; // index i = feedbackIndex i + 1
    mapping(bytes32 once => uint256) public ratedCount; // keccak256(vault, key, role) => successful ratings
    bytes32[] internal _onces;
    mapping(bytes32 once => bool) internal _onceKnown;

    uint256 public violations;
    string public lastViolation;
    uint256 public ratingsOk;
    uint256 public settlementsOk;

    constructor(
        InvoiceMandate vault_,
        SettledInvoiceFeedback adapter_,
        uint256 agentId_,
        address agent_,
        address operator_,
        address identityOwner_,
        address payee0
    ) {
        vault = vault_;
        adapter = adapter_;
        agentId = agentId_;
        agent = agent_;
        operator = operator_;
        identityOwner = identityOwner_;
        stranger = makeAddr("stranger");
        _payees = [payee0, makeAddr("payee-2"), identityOwner_];
    }

    function settle(uint256 idSeed) external {
        (,,, address payTo,,, bytes32 vendor) = vault.mandate();
        vm.prank(agent);
        try vault.payInvoice(_id(idSeed), vendor, payTo, 1e6) {
            settlementsOk++;
        } catch {}
    }

    function rotateMandate(uint256 vendorSeed, uint256 payeeSeed) external {
        vm.prank(operator);
        vault.setMandate(
            agent, _vendors[vendorSeed % 2], _payees[payeeSeed % 3], 1e6, 1_000e6, uint40(block.timestamp + 365 days)
        );
    }

    function give(uint256 raterSeed, uint256 idSeed, uint256 vendorSeed) external {
        address rater = _rater(raterSeed);
        string memory id = _id(idSeed);
        bytes32 vendor = _vendors[vendorSeed % 2];
        (bool settled,,, address settledBy, bytes32 key) = vault.settlementOf(id, vendor);
        SettledInvoiceFeedback.Role role = _roleNow(vendor, rater);
        bytes32 once = keccak256(abi.encode(address(vault), key, role));
        bool expectOk = settled && settledBy == agent && role != SettledInvoiceFeedback.Role.None && rater != agent
            && rater != identityOwner && ratedCount[once] == 0;

        vm.prank(rater);
        try adapter.giveSettledFeedback(agentId, id, vendor, 80, 0, "", bytes32(0)) returns (uint64 index) {
            ratingsOk++;
            if (!expectOk) _violate("a rating went through outside the rules");
            if (index != _entries.length + 1) _violate("feedback index is not the next one");
            if (!_onceKnown[once]) {
                _onceKnown[once] = true;
                _onces.push(once);
            }
            ratedCount[once]++;
            _entries.push(Entry(rater, role, key));
        } catch {
            if (expectOk) _violate("a valid rating was refused");
        }
    }

    function revoke(uint256 indexSeed, uint256 callerSeed) external {
        if (_entries.length == 0) return;
        uint64 index = uint64(1 + indexSeed % _entries.length);
        Entry memory e = _entries[index - 1];
        address caller = callerSeed % 2 == 0 ? e.rater : _rater(callerSeed);
        vm.prank(caller);
        try adapter.revokeSettledFeedback(agentId, index) {
            if (caller != e.rater) _violate("revoked by someone other than the rater");
        } catch {}
    }

    // ---- views for the invariants
    function entries() external view returns (Entry[] memory) {
        return _entries;
    }

    function onces() external view returns (bytes32[] memory) {
        return _onces;
    }

    function isPayee(address who) external view returns (bool) {
        return who == _payees[0] || who == _payees[1] || who == _payees[2];
    }

    // ---- helpers
    function _roleNow(bytes32 vendor, address who) internal view returns (SettledInvoiceFeedback.Role) {
        if (who == operator) return SettledInvoiceFeedback.Role.Operator;
        (,,, address payTo,,, bytes32 mVendor) = vault.mandate();
        if (vendor == mVendor && who == payTo) return SettledInvoiceFeedback.Role.Payee;
        return SettledInvoiceFeedback.Role.None;
    }

    function _rater(uint256 seed) internal view returns (address) {
        uint256 r = seed % 7;
        if (r == 0) return operator;
        if (r < 4) return _payees[r - 1];
        if (r == 4) return stranger;
        if (r == 5) return agent;
        return identityOwner;
    }

    function _id(uint256 seed) internal pure returns (string memory) {
        return string.concat("INV-", vm.toString(seed % 6));
    }

    function _violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }
}

/// @dev Stateful fuzzing of SettledInvoiceFeedback over the real (vendored) ERC-8004 registries and the deployed
///      InvoiceMandate source. Reproduce: `forge test --match-contract Invariant -vv` in erc8004/.
contract SettledInvoiceFeedbackInvariantTest is StdInvariant, Test {
    InvoiceMandate internal vault;
    IdentityRegistryUpgradeable internal identity;
    ReputationRegistryUpgradeable internal reputation;
    SettledInvoiceFeedback internal adapter;
    FeedbackHandler internal handler;
    uint256 internal agentId;
    address internal agent;
    address internal operator = makeAddr("operator");
    address internal identityOwner = makeAddr("identity owner");

    function setUp() public {
        vm.warp(1_795_000_000);
        uint256 agentPk;
        (agent, agentPk) = makeAddrAndKey("agent");
        (address id, address rep, address val) = Deploy8004.deployProxies(address(this));
        Deploy8004.Registries memory r = Deploy8004.upgrade(id, rep, val);
        (identity, reputation) = (r.identity, r.reputation);

        address payee = makeAddr("payee-1");
        vm.startPrank(operator);
        LocalTestUSD8 token = new LocalTestUSD8();
        vault = new InvoiceMandate(ITUSD8(address(token)));
        token.mint(operator, 1_000e6);
        token.transfer(address(vault), 1_000e6);
        vault.setMandate(agent, bytes32("vendor-1"), payee, 1e6, 1_000e6, uint40(block.timestamp + 365 days));
        vm.stopPrank();
        adapter =
            new SettledInvoiceFeedback(IERC8004Reputation(address(reputation)), IInvoiceMandateView(address(vault)));

        vm.startPrank(identityOwner);
        agentId = identity.register("https://example.invalid/agent-registration.json");
        identity.setMetadata(agentId, adapter.VAULT_KEY(), abi.encode(address(vault)));
        uint256 deadline = block.timestamp + 4 minutes;
        identity.setAgentWallet(agentId, agent, deadline, _walletSig(agentId, agent, identityOwner, deadline, agentPk));
        vm.stopPrank();

        handler = new FeedbackHandler(vault, adapter, agentId, agent, operator, identityOwner, payee);
        bytes4[] memory selectors = new bytes4[](6);
        selectors[0] = FeedbackHandler.settle.selector;
        selectors[1] = FeedbackHandler.give.selector;
        selectors[2] = FeedbackHandler.give.selector;
        selectors[3] = FeedbackHandler.give.selector;
        selectors[4] = FeedbackHandler.rotateMandate.selector;
        selectors[5] = FeedbackHandler.revoke.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// Every rating went through exactly when the rules allow it: a settled invoice of the bound vault, settled by
    /// the agent's verified wallet, rated by a counterparty (the operator, or the current mandate's payee for that
    /// vendor) that is neither the agent wallet nor its identity owner; only the rater can revoke.
    function invariant_ratingsFollowTheRules() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// At most one rating per (settlement, role), whatever the payee rotations and revocations; `rated` agrees.
    function invariant_oneRatingPerRolePerSettlement() public view {
        bytes32[] memory os = handler.onces();
        for (uint256 i; i < os.length; i++) {
            assertEq(handler.ratedCount(os[i]), 1, "a (settlement, role) rated more than once");
            assertTrue(adapter.rated(os[i]), "rated flag");
        }
    }

    /// Every entry the adapter wrote is anchored in a real settlement of the bound vault by the agent wallet, and its
    /// rater is a counterparty (operator or a payee) that is not the agent or its owner.
    function invariant_everyEntryIsAnchoredByACounterparty() public view {
        FeedbackHandler.Entry[] memory es = handler.entries();
        assertEq(adapter.anchorCount(agentId), es.length, "entries written");
        assertEq(reputation.getLastIndex(agentId, address(adapter)), es.length, "registry entries from the adapter");
        for (uint256 i; i < es.length; i++) {
            SettledInvoiceFeedback.Anchor memory a = adapter.anchorOf(agentId, uint64(i + 1));
            assertEq(a.rater, es[i].rater, "anchor rater");
            assertEq(uint8(a.role), uint8(es[i].role), "anchor role");
            assertEq(a.vault, address(vault), "anchor vault");
            assertTrue(a.rater == operator || handler.isPayee(a.rater), "rater is a counterparty");
            assertTrue(a.rater != agent && a.rater != identityOwner, "no self-feedback");
            (bool settled,,, address by, bytes32 key) = vault.settlementOf(a.invoiceId, a.vendor);
            assertTrue(settled, "anchored invoice is settled");
            assertEq(by, agent, "settled by the agent wallet");
            assertEq(key, a.invoiceKey, "anchor key");
        }
    }

    function _walletSig(uint256 id, address wallet, address owner, uint256 deadline, uint256 pk)
        internal
        view
        returns (bytes memory)
    {
        bytes32 typeHash = keccak256("AgentWalletSet(uint256 agentId,address newWallet,address owner,uint256 deadline)");
        bytes32 domainSep = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ERC8004IdentityRegistry"),
                keccak256("1"),
                block.chainid,
                address(identity)
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", domainSep, keccak256(abi.encode(typeHash, id, wallet, owner, deadline)))
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }
}
