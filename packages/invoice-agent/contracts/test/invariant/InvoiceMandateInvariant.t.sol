// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {console} from "forge-std/console.sol";
import {InvoiceMandate, ITUSD8} from "../../src/InvoiceMandate.sol";
import {InvoiceMandateHandler, RecordingTUSD8} from "./InvoiceMandateHandler.sol";

/// @dev Stateful fuzzing of the deployed InvoiceMandate (source unchanged). The handler calls it as the operator, the
///      agents, a stranger and a funder, crosses UTC midnights, changes / pauses / revokes the mandate, deposits and
///      withdraws; the properties below must hold after every call of every run. Runs and depth: foundry.toml
///      [invariant]. Reproduce: `forge test --match-contract Invariant -vv`.
contract InvoiceMandateInvariantTest is StdInvariant, Test {
    RecordingTUSD8 internal token;
    InvoiceMandate internal vault;
    InvoiceMandateHandler internal handler;
    address internal operator = makeAddr("operator");

    function setUp() public {
        vm.warp(1_795_000_000);
        token = new RecordingTUSD8();
        vm.prank(operator);
        vault = new InvoiceMandate(ITUSD8(address(token)));
        token.setVault(address(vault));
        vm.prank(operator);
        vault.setMandate(
            makeAddr("agentA"), bytes32("acme"), makeAddr("payA"), 10e6, 50e6, uint40(block.timestamp + 5 days)
        );

        handler = new InvoiceMandateHandler(vault, token, operator);
        handler.deposit(200e6, false);

        // Repeated selectors are weights: payments across midnights are the point; pause / revoke stay rarer than
        // unpause / setMandate so that the mandate is usable most of the time.
        bytes4[] memory selectors = new bytes4[](19);
        selectors[17] = InvoiceMandateHandler.unpause.selector;
        selectors[18] = InvoiceMandateHandler.setMandate.selector;
        selectors[0] = InvoiceMandateHandler.payInvoice.selector;
        selectors[1] = InvoiceMandateHandler.payInvoice.selector;
        selectors[2] = InvoiceMandateHandler.payInvoice.selector;
        selectors[3] = InvoiceMandateHandler.payInvoice.selector;
        selectors[4] = InvoiceMandateHandler.payInvoice.selector;
        selectors[5] = InvoiceMandateHandler.warp.selector;
        selectors[6] = InvoiceMandateHandler.warp.selector;
        selectors[7] = InvoiceMandateHandler.warp.selector;
        selectors[8] = InvoiceMandateHandler.setMandate.selector;
        selectors[9] = InvoiceMandateHandler.setMandate.selector;
        selectors[10] = InvoiceMandateHandler.unpause.selector;
        selectors[11] = InvoiceMandateHandler.unpause.selector;
        selectors[12] = InvoiceMandateHandler.deposit.selector;
        selectors[13] = InvoiceMandateHandler.withdraw.selector;
        selectors[14] = InvoiceMandateHandler.sweepVaultToken.selector;
        selectors[15] = InvoiceMandateHandler.pause.selector;
        selectors[16] = InvoiceMandateHandler.revokeAgent.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// (e) + (f) + the model: every payInvoice / withdraw / admin call succeeded exactly when the independent model
    /// said it must (only the agent, not paused, before the expiry, amount <= maxPerInvoice, ...), and no
    /// non-operator changed the mandate, paused, revoked or withdrew.
    function invariant_callsMatchTheModel() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// (a) The daily limit is per CALENDAR UTC day (block.timestamp / 1 days), with today's spending carried over a
    /// mandate change. True invariant: on each UTC day, the total paid that day <= the maxPerDay in force at that day's
    /// last payment (each payment checks the running total against the limit in force, so the final total is bounded
    /// by the last one), hence <= the largest maxPerDay ever set. It is NOT a rolling 24 h bound: two consecutive days
    /// may together reach 2x the limit within seconds around midnight (README "limits"; the `_documented` test).
    function invariant_dailyLimitPerCalendarUtcDay() public view {
        uint256[] memory days_ = handler.payDays();
        uint256 maxEver = handler.maxLimitEver();
        for (uint256 i; i < days_.length; i++) {
            uint256 d = days_[i];
            uint256 paid = handler.paidOnDay(d);
            assertLe(paid, handler.limitAtLastPayment(d), "paid on a UTC day > the limit in force");
            assertLe(paid, maxEver, "paid on a UTC day > the largest maxPerDay");
            assertLe(paid + handler.paidOnDay(d + 1), 2 * maxEver, "two consecutive UTC days > 2x maxPerDay");
        }
        if (days_.length != 0) {
            uint256 last = days_[days_.length - 1];
            assertEq(vault.day(), last, "vault.day() = the UTC day of the last payment");
            assertEq(vault.spentToday(), handler.paidOnDay(last), "spentToday = paid on that day");
        }
    }

    /// (b) + (f) Each (invoiceId, vendor) key settles at most once; the vault's record matches the one payment.
    function invariant_eachInvoiceSettlesAtMostOnce() public view {
        bytes32[] memory keys = handler.keys();
        for (uint256 i; i < keys.length; i++) {
            InvoiceMandateHandler.Settled memory s = handler.settled(keys[i]);
            (address by, uint48 amount, uint48 blockNumber) = vault.settlements(keys[i]);
            assertLe(s.count, 1, "an invoice key settled twice");
            assertEq(blockNumber != 0, s.count == 1, "settlement record vs successful payments");
            if (s.count == 1) {
                assertEq(amount, s.amount, "settled amount");
                assertEq(blockNumber, s.blockNumber, "settled block");
                assertEq(by, s.agent, "settled by");
                assertLe(s.amount, s.capAtSettlement, "(f) amount > maxPerInvoice at settlement");
            }
        }
    }

    /// (c) Funds leave the vault only to a registered payee (payInvoice) or to the operator / an address the operator
    /// chose (withdraw / withdrawTo): the token's own record of every outflow, per recipient, equals the handler's.
    function invariant_fundsLeaveOnlyToPayeeOrOperator() public view {
        address[] memory rs = token.recipients();
        uint256 sum;
        for (uint256 i; i < rs.length; i++) {
            assertTrue(
                handler.allowedRecipient(rs[i]), "the vault paid an address that is neither payee nor operator's"
            );
            assertEq(token.outTo(rs[i]), handler.ghostOutTo(rs[i]), "outflow to a recipient vs expected");
            sum += token.outTo(rs[i]);
        }
        assertEq(sum, token.totalOut(), "sum of outflows");
        assertEq(token.totalOut(), handler.ghostPaid() + handler.ghostWithdrawn(), "outflows = payments + withdrawals");
    }

    /// (d) Conservation: vault balance + everything paid + everything withdrawn == everything deposited.
    function invariant_tokenConservation() public view {
        assertEq(token.totalIn(), handler.ghostDeposited(), "inflows seen by the token");
        assertEq(
            token.balanceOf(address(vault)) + handler.ghostPaid() + handler.ghostWithdrawn(),
            handler.ghostDeposited(),
            "balance + outflows == inflows"
        );
    }

    /// Immutables never move (no admin above the operator).
    function invariant_operatorAndTokenFixed() public view {
        assertEq(vault.operator(), operator);
        assertEq(address(vault.token()), address(token));
    }

    function afterInvariant() public view {
        console.log("pays ok / refused:", handler.paysOk(), handler.paysRefused());
        console.log("withdraws ok / mandates set:", handler.withdrawsOk(), handler.mandatesSet());
        console.log("UTC day crossings:", handler.dayCrossings());
    }
}
