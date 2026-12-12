import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import { isDemoMode } from "@/lib/demo/config";

export async function POST(req: NextRequest) {
  if (!isDemoMode()) {
    return NextResponse.json({ error: "Not available outside demo mode" }, { status: 404 });
  }

  try {
    const body = await req.json();
    const name = String(body.name || "").trim();
    const company = String(body.company || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").trim();
    const notes = String(body.notes || "").trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json(
        { error: "Please enter a valid work email address." },
        { status: 400 },
      );
    }
    if (!company) {
      return NextResponse.json(
        { error: "Please enter your company name." },
        { status: 400 },
      );
    }

    await connectDB();
    const refId = `WL-${Date.now().toString(36).toUpperCase()}`;
    await mongoose.connection.collection("demo_waitlist").insertOne({
      refId,
      name: name || company,
      company,
      email,
      phone: phone || null,
      notes: notes || null,
      source: "public-demo",
      createdAt: new Date(),
    });

    return NextResponse.json({
      success: true,
      refId,
      message: "Request recorded. We will reach out with a dedicated sandbox invite.",
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Could not submit waitlist request" },
      { status: 500 },
    );
  }
}

